const redisClient = require('../config/redis.config');

module.exports = (io, socket) => {
  if (socket.role !== "driver") return;

  const driverId = socket.userId;

  socket.on("driver:online", async (data) => {
    const { lat, lng } = data;

    if (!lat || !lng) {
      socket.emit("error", { message: "GPS coordinates required to go online." });
      return;
    }

    try {
      await redisClient.set(`driver:socket:${driverId}`, socket.id, "EX", 86400);

      await redisClient.geoadd("drivers:online", Number(lng), Number(lat), String(driverId));

      await redisClient.hset(`driver:profile:${driverId}`, 
        "status", "AVAILABLE",
        "lastUpdated", Date.now().toString()
      );

      await socket.join(`driver:${driverId}`);

      console.log(`Driver ${driverId} is online. Live tracking bound to socket: ${socket.id}`);
      socket.emit("driver:status:updated", { status: "AVAILABLE" });

    } catch (error) {
      console.error("Failed setting driver status to online in Redis:", error);
      socket.emit("error", { message: "Internal memory tracking error." });
    }
  });

  socket.on("driver:location:update", async (data) => {
    const { lat, lng, rideId } = data;
    if (!lat || !lng) return;

    try {
      await redisClient.geoadd("drivers:online", Number(lng), Number(lat), String(driverId));
      await redisClient.hset(`driver:profile:${driverId}`, "lastUpdated", Date.now().toString());

      if (rideId) {
        io.to(rideId.toString()).emit("captain:location:update", { lat, lng });
      }
    } catch (error) {
      console.error(`Telemetry streaming failed for driver: ${driverId}`, error);
    }
  });

  socket.on("disconnect", async () => {
    try {
      await redisClient.del(`driver:socket:${driverId}`);
      await redisClient.zrem("drivers:online", String(driverId));
      await redisClient.hset(`driver:profile:${driverId}`, "status", "OFFLINE");
      
      console.log(`Driver ${driverId} disconnected. Flushed from runtime tracking maps.`);
    } catch (error) {
      console.error("Error running cleanup operations inside disconnect hook:", error);
    }
  });
};