const mongoose = require("mongoose");
const Ride = require("../models/ride.model");
const { getDistanceAndETA } = require("./map.service");
const { calculateFare } = require("./price.service");
const captainService = require("./captain.service"); 
const redis = require("../config/redis.config");      

const { getIO } = require("../sockets/index");

const pendingAborts = new Set();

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

const notifyExpired = (ride) => {
  try {
    const io = getIO();
    if (!io) return;
    io.to(ride.passengerId.toString()).emit("ride:expired", {
      rideId: ride._id,
      message: "No captains accepted your request. Please try again."
    });
    // Lets captains drop the request card.
    io.emit("ride:cancelled", { rideId: ride._id });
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
      notifyExpired(ride);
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

exports.createRide = async ({
  passengerId,
  pickup,
  destination,
  clientRequestId,
}) => {
  // Expire this passenger's own stale request first, so a request nobody accepted
  // never blocks them, even if the sweeper hasn't run yet.
  await exports.expireStalePendingRides({ passengerId });

  // Fast-path check for a friendly error. The real guarantee is the unique partial
  // index on the model, which also catches concurrent requests (see catch below).
  const existingActiveRide = await Ride.findOne({
    passengerId,
    status: { $in: Ride.ACTIVE_STATUSES }
  });

  if (existingActiveRide) {
    throw new Error("USER_HAS_ACTIVE_RIDE");
  }

  // Early exits to skip wasted work. The abort marker is left in place (it expires
  // on its own) so the post-insert check below still sees it.
  if (clientRequestId && pendingAborts.has(clientRequestId)) {
    throw new Error("REQUEST_CANCELLED");
  }

  const { distanceKm, durationMin } = await getDistanceAndETA(
    { lat: pickup.lat, lng: pickup.lng },
    { lat: destination.lat, lng: destination.lng }
  );

  if (clientRequestId && pendingAborts.has(clientRequestId)) {
    throw new Error("REQUEST_CANCELLED");
  }

const crypto = require("crypto");

  const fare = calculateFare(Number(distanceKm), Number(durationMin));
  
  const otp = crypto.randomInt(100000, 999999).toString();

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
    // A concurrent request created an active ride between our check and this insert.
    if (err?.code === 11000 && err.keyPattern?.passengerId) {
      throw new Error("USER_HAS_ACTIVE_RIDE");
    }
    throw err;
  }

  // The cancel may have arrived while we were inserting. cancelRideByRequestId sets
  // the marker BEFORE looking for the ride, and we check it AFTER inserting, so in
  // any interleaving one side sees the other: no orphaned PENDING ride.
  if (clientRequestId && pendingAborts.has(clientRequestId)) {
    await Ride.findOneAndUpdate(
      { _id: ride._id, status: "PENDING" },
      { $set: { status: "CANCELLED", cancelReason: "PASSENGER" } }
    );
    throw new Error("REQUEST_CANCELLED");
  }

  const nearbyCaptains = await captainService.findNearbyCaptains(pickup.lat, pickup.lng);
  console.log("Nearby Captains matched in spatial index:", nearbyCaptains);

  const nearbySocketIds = [];

  for (const captain of nearbyCaptains) {
    let socketId = null;
    let targetCaptainId = captain && typeof captain === 'object' && captain.captainId ? captain.captainId : captain;

    if (!targetCaptainId) continue;

    const activeRideForCaptain = await Ride.findOne({
      captainId: targetCaptainId,
      status: { $in: ["ACCEPTED", "ARRIVED", "ONGOING"] }
    });

    if (activeRideForCaptain) {
      console.log(`Captain ${targetCaptainId} is busy, skipping broadcast.`);
      continue;
    }

    const lookupKey = `driver:socket:${targetCaptainId}`;

    try {
      socketId = await redis.get(lookupKey);
    } catch (redisError) {
      console.error(`Redis core extraction failed for key [${lookupKey}]:`, redisError.message);
    }

    if (socketId) {
      nearbySocketIds.push(socketId);
    }
  }

  return { ride, nearbySocketIds };
};

// Statuses from which a passenger may still cancel.
const CANCELLABLE_STATUSES = ["PENDING", "ACCEPTED", "ARRIVED"];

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

exports.getCaptainActiveRide = async (captainId) => {
    const ride = await Ride.findOne({
        captainId,
        status: { $in: ["ACCEPTED", "ARRIVED", "ONGOING"] }
    })
    .select('+otp')
    .populate('passengerId', 'firstname lastname phone')
    .sort({ createdAt: -1 });

    return ride;
};

exports.cancelRideByRequestId = async ({ clientRequestId, passengerId }) => {
    if (!clientRequestId) throw new Error("CLIENT_REQUEST_ID_REQUIRED");

    // Mark FIRST, then look for the ride (see the post-insert check in createRide).
    pendingAborts.add(clientRequestId);
    setTimeout(() => pendingAborts.delete(clientRequestId), 60000).unref?.();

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

exports.getActiveRide = async (passengerId) => {
    // Don't show (or let the client resume) a request that has already timed out.
    await exports.expireStalePendingRides({ passengerId });

    const ride = await Ride.findOne({
        passengerId,
        status: { $in: ["PENDING", "ACCEPTED", "ARRIVED", "ONGOING"] }
    })
    .select('+otp')
    .populate('captainId', 'firstname lastname phone vehicle')
    .sort({ createdAt: -1 });

    return ride;
};