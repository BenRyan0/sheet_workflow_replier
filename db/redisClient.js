const redis = require("redis");

// Create Redis client (local only)
const redisClient = redis.createClient({
  url: "redis://localhost:6379",
});

// Handle errors
redisClient.on("error", (err) => {
  console.error("Redis Client Error:", err);
});

redisClient.on("ready", () => {
  console.log("Redis client ready (local)");
});

// Connect
(async () => {
  try {
    await redisClient.connect();
    console.log("Connected to local Redis");
  } catch (err) {
    console.error("Redis Connection Failed:", err);
  }
})();

// Graceful shutdown
process.on("SIGINT", async () => {
  try {
    await redisClient.quit();
    console.log("Redis connection closed.");
  } catch (err) {
    console.error("Error closing Redis:", err);
  }
  process.exit(0);
});

module.exports = redisClient;
