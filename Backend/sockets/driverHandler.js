const redisClient = require('../config/redis.config');

// How long a captain counts as online without a location update. The captain app
// sends one every 3 s, so 90 s tolerates brief network drops, while a crashed
// server or killed app stops being matched within 90 s (it used to be 24 h).
const SOCKET_TTL_SEC = 90;

// Deletes the presence key and geo entry only if they still belong to THIS socket.
// Without the check, a reconnect race (new socket registers, then the old socket's
// disconnect fires) would take a connected captain offline.
const RELEASE_IF_OWNER = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  redis.call('del', KEYS[1])
  redis.call('zrem', KEYS[2], ARGV[2])
  return 1
end
return 0`;

module.exports = (io, socket, { authorizeRideRoom, isValidCoord }) => {
  if (socket.role !== "driver") return;

  const driverId = String(socket.userId);
  const socketKey = `driver:socket:${driverId}`;

  // Registers/refreshes presence: live socket key (with TTL) + position in the geo set.
  const heartbeat = (lat, lng) =>
    redisClient
      .pipeline()
      .set(socketKey, socket.id, "EX", SOCKET_TTL_SEC)
      .geoadd("drivers:online", Number(lng), Number(lat), driverId)
      .hset(`driver:profile:${driverId}`, "lastUpdated", Date.now().toString())
      .exec();

  socket.on("driver:online", async (data) => {
    const { lat, lng } = data || {};

    if (!isValidCoord(lat, lng)) {
      socket.emit("error", { message: "GPS coordinates required to go online." });
      return;
    }

    try {
      await heartbeat(lat, lng);
      await redisClient.hset(`driver:profile:${driverId}`, "status", "AVAILABLE");

      console.log(`Driver ${driverId} is online. Live tracking bound to socket: ${socket.id}`);
      socket.emit("driver:status:updated", { status: "AVAILABLE" });

    } catch (error) {
      console.error("Failed setting driver status to online in Redis:", error);
      socket.emit("error", { message: "Internal memory tracking error." });
    }
  });

  socket.on("driver:location:update", async (data) => {
    const { lat, lng, rideId } = data || {};
    if (!isValidCoord(lat, lng)) return;

    try {
      await heartbeat(lat, lng);

      // Relay only to a ride this captain is actually assigned to.
      if (rideId && (await authorizeRideRoom(socket, rideId))) {
        socket.to(String(rideId)).emit("captain:location:update", { lat: Number(lat), lng: Number(lng) });
      }
    } catch (error) {
      console.error(`Telemetry streaming failed for driver: ${driverId}`, error);
    }
  });

  socket.on("disconnect", async () => {
    try {
      const released = await redisClient.eval(RELEASE_IF_OWNER, 2, socketKey, "drivers:online", socket.id, driverId);
      if (released) {
        await redisClient.hset(`driver:profile:${driverId}`, "status", "OFFLINE");
        console.log(`Driver ${driverId} disconnected. Flushed from runtime tracking maps.`);
      }
    } catch (error) {
      console.error("Error running cleanup operations inside disconnect hook:", error);
    }
  });
};
