const express = require("express");
const router = express.Router();
const rideController = require("../controllers/ride.acceptance.controller");
const { captainMiddleware } = require("../middlewares/auth.captain.middleware");

// Fail at startup rather than silently serving captain routes without auth.
// (This file used to fall back to a pass-through "emergency bypass" middleware.)
if (typeof captainMiddleware !== "function") {
  throw new Error("auth.captain.middleware must export captainMiddleware()");
}

router.get("/captain/active", captainMiddleware, rideController.getCaptainActiveRide);
router.get("/captain/history", captainMiddleware, rideController.getCaptainRideHistory);
router.post("/accept", captainMiddleware, rideController.acceptRide);
router.post("/arrive", captainMiddleware, rideController.arrivedAtPickup);
router.post("/start", captainMiddleware, rideController.startRide);
router.post("/end", captainMiddleware, rideController.endRide);

module.exports = router;
