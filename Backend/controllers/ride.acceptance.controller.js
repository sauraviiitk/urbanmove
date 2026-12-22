const mongoose = require("mongoose");
const Ride = require("../models/ride.model");
const redis = require("../config/redis.config");
const rideService = require("../services/ride.service");

const CAPTAIN_ACTIVE_STATUSES = rideService.CAPTAIN_ACTIVE_STATUSES;

const MAX_OTP_ATTEMPTS = 5;
const OTP_LOCK_SECONDS = 15 * 60;

// Sends an event to the passenger's room. Best-effort: the ride state is already
// committed, so a socket failure must never turn the response into an error.
const emitToPassenger = (req, ride, event, payload) => {
  try {
    const io = req.app ? req.app.get("io") : null;
    if (io && ride.passengerId) io.to(ride.passengerId.toString()).emit(event, payload);
  } catch (err) {
    console.error(`Failed to emit ${event} for ride ${ride._id}:`, err.message);
  }
};

const busyResponse = (res) => res.status(409).json({
  success: false,
  code: "CAPTAIN_HAS_ACTIVE_RIDE",
  message: "You already have an active ride. Complete it before accepting another."
});

// What the captain sees about an accepted ride (never includes the OTP).
const captainRideView = (ride, captain) => ({
  _id: ride._id,
  status: ride.status,
  fare: ride.fare,
  pickup: ride.pickup,
  destination: ride.destination,
  captain
});

exports.acceptRide = async (req, res) => {
  const { rideId } = req.body;
  
  const captainUser = req.captain || req.user;
  
  if (!captainUser) {
    return res.status(401).json({ 
      success: false, 
      message: "Unauthorized. Captain identity missing from request pipelines." 
    });
  }

  const captainId = captainUser._id;
  
  const captainName = captainUser.firstname 
    ? `${captainUser.firstname} ${captainUser.lastname || ""}`.trim() 
    : "Your Captain";
    
  const captainPhone = captainUser.phone || "N/A";

  if (!rideId) {
    return res.status(400).json({ success: false, message: "Ride identifier is missing." });
  }

  if (!mongoose.isValidObjectId(rideId)) {
    return res.status(400).json({ success: false, message: "Invalid ride identifier." });
  }

  const lockKey = `lock:ride:${rideId}`;
  let lockAcquired = false;

  const captainInfo = { name: captainName, phone: captainPhone };
  let updatedRide;

  // ---- Phase 1: the transaction. Errors here mean the ride was NOT assigned. ----
  try {
    const current = await Ride.findOne({
      captainId,
      status: { $in: CAPTAIN_ACTIVE_STATUSES }
    });
    if (current) {
      // Retry of an accept that already succeeded (lost response, double tap):
      // the ride is theirs, so say so instead of reporting an error.
      if (String(current._id) === String(rideId)) {
        return res.status(200).json({
          success: true,
          message: "Ride already assigned to you.",
          ride: captainRideView(current, captainInfo)
        });
      }
      // Fast-path friendly error; the unique index on captainId is the real guarantee.
      return busyResponse(res);
    }

    const acquireLock = await redis.set(lockKey, captainId.toString(), "NX", "EX", 15);

    if (!acquireLock) {
      const holder = await redis.get(lockKey);
      if (holder === captainId.toString()) {
        // Same captain's other request is mid-flight; it will report the outcome.
        return res.status(409).json({
          success: false,
          code: "ACCEPT_IN_PROGRESS",
          message: "Your acceptance for this ride is already being processed."
        });
      }
      console.warn(`Redis Lock Blocked: Captain ${captainId} denied access to Ride ${rideId}`);
      return res.status(409).json({
        success: false,
        code: "RIDE_TAKEN",
        message: "Too slow! Another captain has already accepted this ride request."
      });
    }
    lockAcquired = true;

    updatedRide = await Ride.findOneAndUpdate(
      {
        _id: rideId,
        status: "PENDING",
        // A request past its timeout is dead even if the sweeper hasn't reached it yet;
        // otherwise a captain could accept a ride the passenger was just told expired.
        createdAt: { $gte: rideService.pendingCutoff() }
      },
      {
        $set: {
          status: "ACCEPTED", 
          captainId: captainId, 
        }
      },
      { new: true }
    ).select('+otp'); // passengerId stays an ObjectId: only needed for the socket room

    if (!updatedRide) {
      await redis.del(lockKey);
      lockAcquired = false;
      return res.status(409).json({
        success: false,
        code: "RIDE_NOT_PENDING",
        message: "This ride transaction is no longer active or pending."
      });
    }
  } catch (error) {
    // Release the ride lock so another captain can take this ride, but only if this
    // request holds it; otherwise we'd delete another captain's lock.
    if (lockAcquired) {
      try { await redis.del(lockKey); } catch (_) {}
    }

    // Captain accepted another ride concurrently; the unique index rejected this one.
    if (error?.code === 11000 && error.keyPattern?.captainId) {
      return res.status(409).json({
        success: false,
        code: "CAPTAIN_HAS_ACTIVE_RIDE",
        message: "You already have an active ride. Complete it before accepting another."
      });
    }

    console.error("Critical exception inside Ride Acceptance Pipeline:", error.message);
    return res.status(500).json({ success: false, error: error.message });
  }

  // ---- Phase 2: the ride IS committed to this captain. ----
  // Nothing below may turn this into an error response: a failed side effect must
  // never tell the captain "failed" for a ride that is actually theirs.
  // (Ride history is not written here: both history endpoints query the Ride
  // collection directly, so the old User/Captain `history` $addToSet writes were
  // unused and only added a failure point after the commit.)
  console.log(`Ride ${rideId} committed to captain ${captainId}`);

  try {
    const io = req.app ? req.app.get("io") : null;
    if (io && typeof io.to === "function") {
      if (updatedRide.passengerId) {
        io.to(updatedRide.passengerId.toString()).emit("ride:accepted", {
          message: "Your driver is heading your way!",
          ride: {
            ...captainRideView(updatedRide, captainInfo),
            otp: updatedRide.otp // passenger only
          }
        });
      }
      // Put both parties' sockets in the ride room server-side, so live location sharing
      // works without trusting a client-side join (clients re-join on reconnect via
      // join:room, which checks they belong to the ride).
      if (typeof io.in === "function") {
        io.in(String(captainId)).socketsJoin(String(updatedRide._id));
        if (updatedRide.passengerId) io.in(String(updatedRide.passengerId)).socketsJoin(String(updatedRide._id));
      }
      // Only the captains who were offered this ride need to drop their request card.
      rideService.notifyRideCaptains(updatedRide._id, "ride:confirmed", { rideId: updatedRide._id }, io);
    } else {
      console.error("Socket server unavailable; passenger will see the ride on next /active poll.");
    }
  } catch (notifyError) {
    console.error(`Ride ${rideId} accepted but notification failed:`, notifyError.message);
  }

  return res.status(200).json({
    success: true,
    message: "Ride secured successfully.",
    ride: captainRideView(updatedRide, captainInfo)
  });
};

exports.arrivedAtPickup = async (req, res) => {
  const { rideId } = req.body;
  const captainUser = req.captain || req.user;
  
  if (!captainUser) {
    return res.status(401).json({ success: false, message: "Unauthorized." });
  }

  if (!mongoose.isValidObjectId(rideId)) {
    return res.status(400).json({ success: false, message: "Valid rideId is required." });
  }

  try {
    const ride = await Ride.findOneAndUpdate(
      { _id: rideId, captainId: captainUser._id, status: "ACCEPTED" },
      { $set: { status: "ARRIVED" } },
      { new: true }
    );

    if (!ride) {
      const existing = await Ride.findOne({ _id: rideId, captainId: captainUser._id });
      if (!existing) {
        return res.status(404).json({ success: false, message: "Ride not found." });
      }
      if (existing.status === "ARRIVED") {
        // Idempotent retry.
        return res.status(200).json({ success: true, message: "Already arrived at pickup", ride: existing });
      }
      return res.status(409).json({ success: false, message: `Cannot mark arrived from status ${existing.status}.` });
    }

    emitToPassenger(req, ride, "ride:arrived", {
      message: "Your captain has arrived at the pickup location.",
      ride: { _id: ride._id, status: ride.status }
    });

    return res.status(200).json({ success: true, message: "Arrived at pickup", ride });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

exports.startRide = async (req, res) => {
  const { rideId, otp } = req.body;
  const captainUser = req.captain || req.user;

  if (!captainUser) {
    return res.status(401).json({ success: false, message: "Unauthorized." });
  }

  const otpStr = otp === undefined || otp === null ? "" : String(otp).trim();
  if (!mongoose.isValidObjectId(rideId) || !/^\d{6}$/.test(otpStr)) {
    return res.status(400).json({ success: false, message: "rideId and a 6-digit otp are required." });
  }

  // Brute-force guard: a 6-digit OTP with unlimited guesses can be found by any
  // captain assigned to the ride. Count attempts per ride+captain (per captain so a
  // different captain can't lock the real one out). Fails open if Redis is down.
  const attemptsKey = `otp:attempts:${rideId}:${captainUser._id}`;
  try {
    const attempts = await redis.incr(attemptsKey);
    if (attempts === 1) await redis.expire(attemptsKey, OTP_LOCK_SECONDS);
    if (attempts > MAX_OTP_ATTEMPTS) {
      return res.status(429).json({
        success: false,
        code: "OTP_ATTEMPTS_EXCEEDED",
        message: `Too many OTP attempts. Try again in ${Math.round(OTP_LOCK_SECONDS / 60)} minutes.`
      });
    }
  } catch (redisErr) {
    console.error("OTP attempt counter unavailable:", redisErr.message);
  }

  try {
    // Atomic: status, ownership and OTP are verified in the same write that flips the
    // status, so a concurrent passenger cancel can't be overwritten (and vice versa).
    const ride = await Ride.findOneAndUpdate(
      {
        _id: rideId,
        captainId: captainUser._id,
        status: { $in: ["ACCEPTED", "ARRIVED"] },
        otp: otpStr
      },
      { $set: { status: "ONGOING" } },
      { new: true }
    );

    if (ride) {
      redis.del(attemptsKey).catch(() => {});
    }

    if (!ride) {
      const existing = await Ride.findOne({ _id: rideId, captainId: captainUser._id });
      if (!existing) {
        return res.status(404).json({ success: false, message: "Ride not found." });
      }
      if (existing.status === "ONGOING") {
        // Idempotent retry (e.g. first response was lost on the network).
        return res.status(200).json({ success: true, message: "Ride already started", ride: existing });
      }
      if (existing.status !== "ACCEPTED" && existing.status !== "ARRIVED") {
        return res.status(409).json({ success: false, message: `Ride cannot be started from status ${existing.status}.` });
      }
      return res.status(400).json({ success: false, message: "Invalid OTP." });
    }

    emitToPassenger(req, ride, "ride:started", {
      message: "Your ride has started. Have a safe journey!",
      ride
    });

    return res.status(200).json({ success: true, message: "Ride started successfully", ride });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

exports.endRide = async (req, res) => {
  const { rideId } = req.body;
  const captainUser = req.captain || req.user;

  if (!captainUser) {
    return res.status(401).json({ success: false, message: "Unauthorized." });
  }

  if (!mongoose.isValidObjectId(rideId)) {
    return res.status(400).json({ success: false, message: "Valid rideId is required." });
  }

  try {
    // Atomic: only one request can move ONGOING -> COMPLETED. Two concurrent /end calls
    // (double tap, retry) can no longer both "complete" the ride.
    const ride = await Ride.findOneAndUpdate(
      { _id: rideId, captainId: captainUser._id, status: "ONGOING" },
      { $set: { status: "COMPLETED" } },
      { new: true }
    );

    if (!ride) {
      const existing = await Ride.findOne({ _id: rideId, captainId: captainUser._id });
      if (!existing) {
        return res.status(404).json({ success: false, message: "Ride not found." });
      }
      if (existing.status === "COMPLETED") {
        // Idempotent retry: report success, but don't re-emit events.
        return res.status(200).json({ success: true, message: "Ride already completed", ride: existing });
      }
      return res.status(409).json({ success: false, message: `Ride is not ongoing (status: ${existing.status}).` });
    }

    emitToPassenger(req, ride, "ride:completed", {
      message: "Your ride has been completed. Thank you for riding with us!",
      ride: { _id: ride._id, status: ride.status }
    });
    // Ride is over: stop relaying location updates through its room.
    rideService.closeRideRoom(ride._id, req.app.get("io"));

    return res.status(200).json({ success: true, message: "Ride completed successfully", ride });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

exports.getCaptainActiveRide = async (req, res, next) => {
    try {
        const captainId = req.captain._id;
        const ride = await rideService.getCaptainActiveRide(captainId);

        return res.status(200).json({
            success: true,
            ride: ride || null 
        });

    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
};

exports.getCaptainRideHistory = async (req, res, next) => {
    try {
        const captainId = req.captain._id;
        const history = await Ride.find({ captainId: captainId })
            .populate('passengerId', 'firstname lastname phone')
            .sort({ createdAt: -1 });

        return res.status(200).json({
            success: true,
            history: history || []
        });

    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
};