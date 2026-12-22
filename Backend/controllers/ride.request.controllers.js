const rideService = require('../services/ride.service');

/**
 * Tells the captains concerned (those offered the ride, plus the assigned captain)
 * that it was cancelled, then closes the ride's socket room. Best-effort.
 */
const notifyCancelled = async (req, ride) => {
    const io = req.app.get("io");
    await rideService.notifyRideCaptains(ride._id, "ride:cancelled", {
        rideId: ride._id,
        message: "The passenger cancelled this ride."
    }, io);
    rideService.closeRideRoom(ride._id, io);
};

exports.createRide = async (req, res, next) => {
    try {
        const { pickup, destination, clientRequestId } = req.body || {};
        const passengerId = req.user._id;

        const { ride, offeredCaptainIds, replayed } = await rideService.createRide({
            passengerId,
            pickup,
            destination,
            clientRequestId,
        });

        // A retried request returns the original ride; its offers already went out.
        if (replayed) {
            return res.status(200).json({
                success: true,
                replayed: true,
                message: "Ride request already received.",
                ride,
            });
        }

        // Best-effort: the ride exists now, so a socket failure must not fail the request.
        try {
            const io = req.app.get("io");
            if (io && offeredCaptainIds.length > 0) {
                // Each captain socket joins a room named after its captain id on connect,
                // so this reaches every tab/reconnect of that captain.
                io.to(offeredCaptainIds).emit("ride:request", {
                    _id: ride._id,
                    rideId: ride._id,
                    fare: ride.fare,
                    distanceKm: ride.distanceKm,
                    durationMin: ride.durationMin,
                    pickup: ride.pickup,
                    destination: ride.destination,
                    status: "PENDING"
                });
            }
            console.log(`Ride ${ride._id} offered to ${offeredCaptainIds.length} nearby captain(s).`);
        } catch (notifyError) {
            console.error(`Ride ${ride._id} created but offer broadcast failed:`, notifyError.message);
        }

        return res.status(201).json({
            success: true,
            message: "Ride request created successfully. Scanning for nearby captains...",
            ride,
        });

    } catch (error) {
        if (error.message === "INVALID_LOCATION") {
            return res.status(400).json({
                success: false,
                message: "pickup and destination need numeric lat/lng in range and an address."
            });
        }
        if (error.message === "INVALID_CLIENT_REQUEST_ID") {
            return res.status(400).json({
                success: false,
                message: "clientRequestId must be 8-100 characters of letters, digits, '-' or '_'."
            });
        }
        if (error.message === "CLIENT_REQUEST_ID_CONFLICT") {
            return res.status(409).json({
                success: false,
                message: "This clientRequestId is already in use."
            });
        }
        if (error.message === "USER_HAS_ACTIVE_RIDE") {
            return res.status(409).json({
                success: false,
                message: "Cannot request ride: You already have an active or pending booking request."
            });
        }

        if (error.message === "REQUEST_CANCELLED") {
            return res.status(200).json({
                success: false,
                cancelled: true,
                message: "Ride request was cancelled before it could be created."
            });
        }

        next(error);
    }
};

exports.cancelRide = async (req, res, next) => {
    try {
        if (!req.user) {
            return res.status(401).json({ success: false, message: "Unauthorized." });
        }

        const { id } = req.params;
        const passengerId = req.user._id;

        const { ride, changed } = await rideService.cancelRide({ rideId: id, passengerId });

        // Only notify on a real state change; an idempotent retry must not re-broadcast.
        if (ride && changed) {
            await notifyCancelled(req, ride);
        }

        return res.status(200).json({
            success: true,
            message: "Ride cancelled successfully.",
            ride: ride || null,
        });
    } catch (error) {
        if (error.message === "RIDE_NOT_FOUND") {
            return res.status(404).json({ success: false, message: "Ride not found or does not belong to this user." });
        }
        if (error.message === "RIDE_NOT_CANCELLABLE") {
            return res.status(409).json({ success: false, message: "This ride can no longer be cancelled." });
        }
        next(error);
    }
};

exports.cancelRideByRequest = async (req, res, next) => {
    try {
        const { requestId } = req.params;
        const passengerId = req.user._id;

        const result = await rideService.cancelRideByRequestId({
            clientRequestId: requestId,
            passengerId,
        });

        const ride = result?.ride || null;

        if (ride && result.changed) {
            await notifyCancelled(req, ride);
        }

        return res.status(200).json({
            success: true,
            message: "Ride request cancelled successfully.",
            ride,
        });
    } catch (error) {
        if (error.message === "CLIENT_REQUEST_ID_REQUIRED" || error.message === "INVALID_CLIENT_REQUEST_ID") {
            return res.status(400).json({
                success: false,
                message: "A valid requestId is required.",
            });
        }

        next(error);
    }
};

exports.getActiveRide = async (req, res, next) => {
    try {
        const passengerId = req.user._id;
        let ride = await rideService.getActiveRide(passengerId);

        if (ride) {
            ride = ride.toObject();
            if (ride.captainId) {
                ride.captain = {
                    name: `${ride.captainId.firstname} ${ride.captainId.lastname || ''}`.trim(),
                    phone: ride.captainId.phone || 'N/A',
                    vehicle: ride.captainId.vehicle
                };
            }
        }

        return res.status(200).json({
            success: true,
            ride: ride || null 
        });

    } catch (err) {
        next(err);
    }
};

exports.getRideHistory = async (req, res, next) => {
    try {
        const userId = req.user._id;
        const Ride = require("../models/ride.model");
        const history = await Ride.find({ passengerId: userId })
            .populate('captainId', 'firstname lastname vehicle')
            .sort({ createdAt: -1 });

        return res.status(200).json({
            success: true,
            history: history || []
        });

    } catch (err) {
        next(err);
    }
};