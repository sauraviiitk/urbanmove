const crypto = require("crypto");
const mongoose = require("mongoose");
const Ride = require("../models/ride.model");
const { getDistanceAndETA } = require("./map.service");
const { calculateFare } = require("./price.service");
const captainService = require("./captain.service");
const redis = require("../config/redis.config");
const { getIO } = require("../sockets/index");

// Statuses in which a captain is busy with a ride.
const CAPTAIN_ACTIVE_STATUSES = ["ACCEPTED", "ARRIVED", "ONGOING"];
exports.CAPTAIN_ACTIVE_STATUSES = CAPTAIN_ACTIVE_STATUSES;

// Statuses from which a passenger may still cancel.
const CANCELLABLE_STATUSES = ["PENDING", "ACCEPTED", "ARRIVED"];

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

/**
 * Sends an event to the captains a ride concerns: every captain it was offered to,
 * plus the assigned captain. Replaces the old io.emit() that went to every
 * connected socket (passengers included). Captain sockets join a room named after
 * their captain id on connect (see sockets/index.js).
 * Best-effort: never throws.
 */
exports.notifyRideCaptains = async (rideId, event, payload, io) => {
  try {
    io = io || getIO();
    if (!io) return;
    const ride = await Ride.findById(rideId).select("+offeredCaptainIds captainId").lean();
    if (!ride) return;
    const rooms = new Set((ride.offeredCaptainIds || []).map(String));
    if (ride.captainId) rooms.add(String(ride.captainId));
    if (rooms.size) io.to([...rooms]).emit(event, payload);
  } catch (err) {
    console.error(`notifyRideCaptains(${event}) failed for ride ${rideId}:`, err.message);
  }
};

/** Removes every socket from a finished ride's room so no more location updates flow. Best-effort. */
exports.closeRideRoom = (rideId, io) => {
  try {
    io = io || getIO();
    if (io && typeof io.in === "function") io.in(String(rideId)).socketsLeave(String(rideId));
  } catch (err) {
    console.error(`closeRideRoom failed for ride ${rideId}:`, err.message);
  }
};

// ---------------------------------------------------------------------------
// PENDING ride expiry
// ---------------------------------------------------------------------------
// A ride nobody accepts would otherwise stay PENDING forever and block the
// passenger (one-active-ride rule). After this timeout it is cancelled with
// cancelReason NO_CAPTAIN_FOUND.
const PENDING_TIMEOUT_MS =
  (Number(process.env.PENDING_RIDE_TIMEOUT_SEC) || 120) * 1000;
exports.PENDING_TIMEOUT_MS = PENDING_TIMEOUT_MS;

const pendingCutoff = () => new Date(Date.now() - PENDING_TIMEOUT_MS);
exports.pendingCutoff = pendingCutoff;

const notifyExpired = async (ride) => {
  try {
    const io = getIO();
    if (!io) return;
    io.to(ride.passengerId.toString()).emit("ride:expired", {
      rideId: ride._id,
      message: "No captains accepted your request. Please try again."
    });
    // Lets the captains it was offered to drop the request card.
    await exports.notifyRideCaptains(ride._id, "ride:cancelled", { rideId: ride._id }, io);
  } catch (err) {
    console.error(`Expiry notification failed for ride ${ride._id}:`, err.message);
  }
};

/**
 * Cancels PENDING rides older than the timeout. Each ride is expired with its own
 * conditional update, so this is safe to run on several servers at once and can't
 * race with an accept: whichever write lands first wins, the other matches nothing.
 * Pass passengerId to expire only that passenger's rides (used on the request path).
 */
exports.expireStalePendingRides = async ({ passengerId, limit = 200 } = {}) => {
  const cutoff = pendingCutoff();
  const filter = { status: "PENDING", createdAt: { $lt: cutoff } };
  if (passengerId) filter.passengerId = passengerId;

  const stale = await Ride.find(filter).select("_id").limit(limit).lean();
  const expired = [];

  for (const { _id } of stale) {
    const ride = await Ride.findOneAndUpdate(
      { _id, status: "PENDING", createdAt: { $lt: cutoff } },
      { $set: { status: "CANCELLED", cancelReason: "NO_CAPTAIN_FOUND" } },
      { new: true }
    );
    if (ride) {
      expired.push(ride);
      await notifyExpired(ride);
    }
  }
  return expired;
};

let sweeperTimer = null;
exports.startPendingRideSweeper = (intervalMs = 15000) => {
  if (sweeperTimer) return sweeperTimer;
  let running = false;
  sweeperTimer = setInterval(async () => {
    if (running) return; // don't overlap slow sweeps
    running = true;
    try {
      const expired = await exports.expireStalePendingRides();
      if (expired.length) console.log(`Expired ${expired.length} unaccepted ride(s).`);
    } catch (err) {
      console.error("Pending ride sweeper failed:", err.message);
    } finally {
      running = false;
    }
  }, intervalMs);
  sweeperTimer.unref?.();
  return sweeperTimer;
};

// ---------------------------------------------------------------------------
// Request abort markers (cancel of a request whose ride may not exist yet)
// ---------------------------------------------------------------------------
// Stored in Redis, not process memory, so a cancel handled by one server is seen
// by the server that is creating the ride. Keyed by passenger so one user can
// never abort another user's request.
const ABORT_TTL_SEC = 120;
const abortKey = (passengerId, clientRequestId) =>
  `ride:abort:${passengerId}:${clientRequestId}`;

const markAborted = async (passengerId, clientRequestId) => {
  try {
    await redis.set(abortKey(passengerId, clientRequestId), "1", "EX", ABORT_TTL_SEC);
  } catch (err) {
    // The DB cancel below still runs; at worst a ride created after this point
    // stays PENDING until it expires.
    console.error("Failed to store request abort marker:", err.message);
  }
};

const isAborted = async (passengerId, clientRequestId) => {
  if (!clientRequestId) return false;
  try {
    return (await redis.get(abortKey(passengerId, clientRequestId))) !== null;
  } catch (err) {
    console.error("Failed to read request abort marker:", err.message);
    return false;
  }
};

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------
const CLIENT_REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,100}$/;

const validateClientRequestId = (clientRequestId) => {
  if (clientRequestId === undefined || clientRequestId === null || clientRequestId === "") return undefined;
  if (typeof clientRequestId !== "string" || !CLIENT_REQUEST_ID_RE.test(clientRequestId)) {
    throw new Error("INVALID_CLIENT_REQUEST_ID");
  }
  return clientRequestId;
};
exports.validateClientRequestId = validateClientRequestId;

const validatePoint = (p) => {
  if (!p || typeof p !== "object") return null;
  const lat = Number(p.lat);
  const lng = Number(p.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  if (typeof p.address !== "string" || !p.address.trim()) return null;
  return { lat, lng, address: p.address.trim().slice(0, 500) };
};

/**
 * Looks up an earlier request with the same clientRequestId (a client retry).
 * Returns the replay result, or null if this is a new request.
 */
const findRequestReplay = async (passengerId, clientRequestId) => {
  const prior = await Ride.findOne({ clientRequestId }).select("+otp");
  if (!prior) return null;
  if (String(prior.passengerId) !== String(passengerId)) {
    throw new Error("CLIENT_REQUEST_ID_CONFLICT");
  }
  if (prior.status === "CANCELLED") throw new Error("REQUEST_CANCELLED");
  return { ride: prior, offeredCaptainIds: [], replayed: true };
};

// ---------------------------------------------------------------------------
// Ride creation
// ---------------------------------------------------------------------------

/**
 * Finds online, free captains near the pickup and records who was offered the ride.
 * One query for busy captains and one Redis MGET for sockets, instead of two
 * round-trips per captain. Best-effort: on failure the ride simply gets no offers
 * (and later expires) rather than failing a request whose ride already exists.
 */
const offerToNearbyCaptains = async (ride) => {
  try {
    const nearby = await captainService.findNearbyCaptains(ride.pickup.lat, ride.pickup.lng);
    const ids = [...new Set(
      (nearby || [])
        .map((c) => (c && typeof c === "object" ? c.captainId : c))
        .filter((id) => id && mongoose.isValidObjectId(id))
        .map(String)
    )];
    if (!ids.length) return [];

    const busy = new Set(
      (await Ride.distinct("captainId", {
        captainId: { $in: ids },
        status: { $in: CAPTAIN_ACTIVE_STATUSES }
      })).map(String)
    );
    const free = ids.filter((id) => !busy.has(id));
    if (!free.length) return [];

    let sockets = [];
    try {
      sockets = await redis.mget(free.map((id) => `driver:socket:${id}`));
    } catch (err) {
      console.error("Redis MGET for captain sockets failed:", err.message);
      return [];
    }

    const online = free.filter((_, i) => sockets[i]);
    // Captains in the geo set without a live socket key are stale (crashed server,
    // dropped connection): remove them so they stop being matched.
    const stale = free.filter((_, i) => !sockets[i]);
    if (stale.length) {
      redis.zrem("drivers:online", ...stale).catch((err) =>
        console.error("Failed to prune stale drivers:", err.message)
      );
    }

    if (online.length) {
      await Ride.updateOne({ _id: ride._id }, { $set: { offeredCaptainIds: online } });
    }
    return online;
  } catch (err) {
    console.error(`Captain matching failed for ride ${ride._id}:`, err.message);
    return [];
  }
};

exports.createRide = async ({
  passengerId,
  pickup,
  destination,
  clientRequestId,
}) => {
  clientRequestId = validateClientRequestId(clientRequestId);
  pickup = validatePoint(pickup);
  destination = validatePoint(destination);
  if (!pickup || !destination) throw new Error("INVALID_LOCATION");

  // A retry of a request we've already handled returns the same ride instead of
  // failing with USER_HAS_ACTIVE_RIDE (or a duplicate-key 500).
  if (clientRequestId) {
    const replay = await findRequestReplay(passengerId, clientRequestId);
    if (replay) return replay;
  }

  // Expire this passenger's own stale request first, so a request nobody accepted
  // never blocks them, even if the sweeper hasn't run yet.
  await exports.expireStalePendingRides({ passengerId });

  // Fast-path check for a friendly error. The real guarantee is the unique partial
  // index on the model, which also catches concurrent requests (see catch below).
  const existingActiveRide = await Ride.exists({
    passengerId,
    status: { $in: Ride.ACTIVE_STATUSES }
  });
  if (existingActiveRide) throw new Error("USER_HAS_ACTIVE_RIDE");

  // Early exit to skip wasted work. The marker is left in place (it expires on its
  // own) so the post-insert check below still sees it.
  if (await isAborted(passengerId, clientRequestId)) throw new Error("REQUEST_CANCELLED");

  const { distanceKm, durationMin } = await getDistanceAndETA(
    { lat: pickup.lat, lng: pickup.lng },
    { lat: destination.lat, lng: destination.lng }
  );

  if (await isAborted(passengerId, clientRequestId)) throw new Error("REQUEST_CANCELLED");

  const fare = calculateFare(Number(distanceKm), Number(durationMin));
  const otp = crypto.randomInt(100000, 1000000).toString();

  let ride;
  try {
    ride = await Ride.create({
      passengerId,
      pickup,
      destination,
      distanceKm,
      durationMin,
      fare,
      otp,
      status: "PENDING",
      clientRequestId
    });
  } catch (err) {
    if (err?.code === 11000) {
      // Two copies of the same request raced: return the one that won.
      if (clientRequestId) {
        const replay = await findRequestReplay(passengerId, clientRequestId);
        if (replay) return replay;
      }
      // A different request created an active ride between our check and this insert.
      if (err.keyPattern?.passengerId) throw new Error("USER_HAS_ACTIVE_RIDE");
    }
    throw err;
  }

  // The cancel may have arrived while we were inserting. cancelRideByRequestId sets
  // the marker BEFORE looking for the ride, and we check it AFTER inserting, so in
  // any interleaving one side sees the other: no orphaned PENDING ride.
  if (await isAborted(passengerId, clientRequestId)) {
    await Ride.findOneAndUpdate(
      { _id: ride._id, status: "PENDING" },
      { $set: { status: "CANCELLED", cancelReason: "PASSENGER" } }
    );
    throw new Error("REQUEST_CANCELLED");
  }

  const offeredCaptainIds = await offerToNearbyCaptains(ride);
  return { ride, offeredCaptainIds, replayed: false };
};

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------

/**
 * Atomically cancels a ride. The status check and the write happen in one
 * findOneAndUpdate, so a concurrent start/complete by the captain can never be
 * overwritten with CANCELLED.
 * Returns { ride, changed }: changed=false means it was already cancelled (idempotent retry).
 */
exports.cancelRide = async ({ rideId, passengerId }) => {
  if (!rideId) throw new Error("RIDE_ID_REQUIRED");
  if (!mongoose.isValidObjectId(rideId)) throw new Error("RIDE_NOT_FOUND");

  const ride = await Ride.findOneAndUpdate(
    { _id: rideId, passengerId, status: { $in: CANCELLABLE_STATUSES } },
    { $set: { status: "CANCELLED", cancelReason: "PASSENGER" } },
    { new: true }
  );
  if (ride) return { ride, changed: true };

  // Update matched nothing: work out why.
  const existing = await Ride.findOne({ _id: rideId, passengerId });
  if (!existing) throw new Error("RIDE_NOT_FOUND");
  if (existing.status === "CANCELLED") return { ride: existing, changed: false };
  throw new Error("RIDE_NOT_CANCELLABLE");
};

exports.cancelRideByRequestId = async ({ clientRequestId, passengerId }) => {
  if (!clientRequestId) throw new Error("CLIENT_REQUEST_ID_REQUIRED");
  validateClientRequestId(clientRequestId);

  // Mark FIRST, then look for the ride (see the post-insert check in createRide).
  await markAborted(passengerId, clientRequestId);

  // Atomic conditional cancel (same reasoning as cancelRide).
  const cancelled = await Ride.findOneAndUpdate(
    { clientRequestId, passengerId, status: { $in: CANCELLABLE_STATUSES } },
    { $set: { status: "CANCELLED", cancelReason: "PASSENGER" } },
    { new: true }
  );
  if (cancelled) return { ride: cancelled, changed: true };

  const ride = await Ride.findOne({ clientRequestId, passengerId });
  if (ride) {
    // Exists but already past the cancellable window (or already cancelled): leave it alone.
    return { ride, changed: false };
  }

  // Not created yet: the marker set above makes createRide cancel it.
  return { ride: null, marked: true };
};

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

exports.getCaptainActiveRide = async (captainId) => {
  // No '+otp' here: the captain must get the OTP from the passenger, otherwise the
  // start-ride verification is meaningless.
  return Ride.findOne({
    captainId,
    status: { $in: CAPTAIN_ACTIVE_STATUSES }
  })
    .populate("passengerId", "firstname lastname phone")
    .sort({ createdAt: -1 });
};

exports.getActiveRide = async (passengerId) => {
  // Don't show (or let the client resume) a request that has already timed out.
  await exports.expireStalePendingRides({ passengerId });

  // '+otp' is intentional: this is the passenger's own ride, and they show it to the captain.
  return Ride.findOne({
    passengerId,
    status: { $in: Ride.ACTIVE_STATUSES }
  })
    .select("+otp")
    .populate("captainId", "firstname lastname phone vehicle")
    .sort({ createdAt: -1 });
};
