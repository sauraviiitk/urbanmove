const mongoose = require("mongoose");
const Ride = require("../models/ride.model");
const { getDistanceAndETA } = require("./map.service");
const { calculateFare } = require("./price.service");
const captainService = require("./captain.service"); 
const redis = require("../config/redis.config");      

const pendingAborts = new Set();

exports.createRide = async ({
  passengerId,
  pickup,
  destination,
  clientRequestId,
}) => {
  // Fast-path check for a friendly error. The real guarantee is the unique partial
  // index on the model, which also catches concurrent requests (see catch below).
  const existingActiveRide = await Ride.findOne({
    passengerId,
    status: { $in: Ride.ACTIVE_STATUSES }
  });

  if (existingActiveRide) {
    throw new Error("USER_HAS_ACTIVE_RIDE");
  }

  if (clientRequestId && pendingAborts.has(clientRequestId)) {
    pendingAborts.delete(clientRequestId);
    throw new Error("REQUEST_CANCELLED");
  }

  const { distanceKm, durationMin } = await getDistanceAndETA(
    { lat: pickup.lat, lng: pickup.lng },
    { lat: destination.lat, lng: destination.lng }
  );

  if (clientRequestId && pendingAborts.has(clientRequestId)) {
    pendingAborts.delete(clientRequestId);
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
        { $set: { status: "CANCELLED" } },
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

    // Atomic conditional cancel (same reasoning as cancelRide).
    const cancelled = await Ride.findOneAndUpdate(
        { clientRequestId, passengerId, status: { $in: CANCELLABLE_STATUSES } },
        { $set: { status: "CANCELLED" } },
        { new: true }
    );
    if (cancelled) return { ride: cancelled, changed: true };

    const ride = await Ride.findOne({ clientRequestId, passengerId });
    if (ride) {
        // Exists but already past the cancellable window (or already cancelled): leave it alone.
        return { ride, changed: false };
    }

    pendingAborts.add(clientRequestId);
    
    setTimeout(() => pendingAborts.delete(clientRequestId), 60000);

    return { ride: null, marked: true };
};

exports.getActiveRide = async (passengerId) => {
    const ride = await Ride.findOne({
        passengerId,
        status: { $in: ["PENDING", "ACCEPTED", "ARRIVED", "ONGOING"] }
    })
    .select('+otp')
    .populate('captainId', 'firstname lastname phone vehicle')
    .sort({ createdAt: -1 });

    return ride;
};