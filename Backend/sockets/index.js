const socketIO = require("socket.io");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");

let ioInstance = null;

// Ride statuses during which the passenger and captain share a live-location room.
const ROOM_STATUSES = ["ACCEPTED", "ARRIVED", "ONGOING"];

const isValidCoord = (lat, lng) => {
  const la = Number(lat);
  const lo = Number(lng);
  return Number.isFinite(la) && Number.isFinite(lo) && la >= -90 && la <= 90 && lo >= -180 && lo <= 180;
};

/**
 * Joins the socket to a ride's room only if its user is that ride's passenger or
 * assigned captain and the ride is in progress. Previously any socket could join
 * any room, including another passenger's personal room (which receives their OTP).
 * Result is cached by room membership, so the DB is hit once per socket per ride.
 */
async function authorizeRideRoom(socket, rideId) {
  if (!socket.userId || rideId === undefined || rideId === null) return false;
  const room = String(rideId);
  if (!mongoose.isValidObjectId(room)) return false;
  if (socket.rooms.has(room)) return true;

  let owner = null;
  if (socket.role === "driver") owner = { captainId: socket.userId };
  else if (socket.role === "passenger") owner = { passengerId: socket.userId };
  if (!owner) return false;

  const Ride = require("../models/ride.model");
  const allowed = await Ride.exists({ _id: room, ...owner, status: { $in: ROOM_STATUSES } });
  if (!allowed) return false;

  socket.join(room);
  return true;
}

function initsocket(server) {

  const allowedOrigins = [
    "http://localhost:5173",
    process.env.FRONTEND_URL
  ];

  ioInstance = socketIO(server, {
    cors: {
      origin: function (origin, callback) {

        if (!origin) {
          return callback(null, true);
        }

        if (allowedOrigins.includes(origin)) {
          return callback(null, true);
        }

        return callback(new Error("Socket.IO CORS blocked"));
      },

      methods: ["GET", "POST"],
      credentials: true
    }
  });

  const captainModel = require("../models/captain.model");
  const userModel = require("../models/user.model");
  const BlackListTokenModel = require("../models/Blacklisttoken.modle");
  const driverHandler = require("./driverHandler");

  // Identifies the socket's user. Sockets without a valid token may still connect
  // (public pages), but get no userId, so they can't join rooms or send ride events.
  ioInstance.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token) return next();

      const decoded = jwt.verify(token, process.env.JWT_SECRET);

      // A logged-out token must not keep receiving ride events.
      if (await BlackListTokenModel.exists({ token })) return next();

      const captain = await captainModel.exists({ _id: decoded._id });
      if (captain) {
        socket.role = "driver";
        socket.userId = String(decoded._id);
        return next();
      }

      const user = await userModel.exists({ _id: decoded._id });
      if (user) {
        socket.role = "passenger";
        socket.userId = String(decoded._id);
        return next();
      }

      return next();
    } catch (err) {
      return next();
    }
  });

  ioInstance.on("connection", (socket) => {

    console.log(`New real-time handshake established: ${socket.id} (Role: ${socket.role})`);

    // Personal room: server-side events for this user (ride:accepted, ride:request, ...).
    if (socket.userId) {
      socket.join(socket.userId.toString());
    }

    socket.on("join:room", async (data) => {
      try {
        const roomId = data && data.roomId !== undefined && data.roomId !== null ? String(data.roomId) : "";
        if (!roomId) return;

        if (roomId === "captains") {
          if (socket.role === "driver") socket.join("captains");
          return;
        }

        const ok = await authorizeRideRoom(socket, roomId);
        if (!ok) socket.emit("room:denied", { roomId });
      } catch (err) {
        console.error("join:room failed:", err.message);
      }
    });

    socket.on("user:location:update", async (data) => {
      try {
        const { lat, lng, rideId } = data || {};
        if (socket.role !== "passenger" || !isValidCoord(lat, lng)) return;
        if (!(await authorizeRideRoom(socket, rideId))) return;
        socket.to(String(rideId)).emit("user:location:update", { lat: Number(lat), lng: Number(lng) });
      } catch (err) {
        console.error("user:location:update failed:", err.message);
      }
    });

    socket.on("disconnect", () => {
      console.log(`Handshake disconnected: ${socket.id}`);
    });

    driverHandler(ioInstance, socket, { authorizeRideRoom, isValidCoord });
  });

  return ioInstance;
}

function getIO() {
  return ioInstance;
}

module.exports = {
  initsocket,
  getIO,
  authorizeRideRoom
};
