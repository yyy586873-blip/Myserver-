
const express = require("express");
const crypto = require("crypto");
require("dotenv").config();

const app = express();
app.use(express.json({ limit: "32kb" }));

const PORT = process.env.PORT || 10000;
const API_KEY = process.env.APP_API_KEY;

if (!API_KEY) {
    console.error("APP_API_KEY missing in environment variables");
    process.exit(1);
}

const jobs = new Map();
const queue = [];
const JOB_TTL = 10 * 60 * 1000;

function authorized(req, res, next) {
    const key = req.headers["x-api-key"];

    if (!key || key !== API_KEY) {
        return res.status(401).json({ error: "Unauthorized" });
    }

    next();
}

function cleanOldJobs() {
    const cutoff = Date.now() - JOB_TTL;

    for (const [id, job] of jobs.entries()) {
        if (job.createdAt < cutoff) {
            jobs.delete(id);
        }
    }
}

app.get("/", (req, res) => {
    res.json({
        name: "MBLUE AI Backend",
        status: "online"
    });
});

app.get("/health", (req, res) => {
    res.json({
        ok: true,
        service: "mblue-ai",
        time: new Date().toISOString()
    });
});

// App submits a message
app.post("/api/chat", authorized, (req, res) => {
    cleanOldJobs();

    const message = req.body && req.body.message;

    if (typeof message !== "string" || !message.trim()) {
        return res.status(400).json({
            error: "Message is required"
        });
    }

    if (message.length > 8000) {
        return res.status(413).json({
            error: "Message too long"
        });
    }

    const id = crypto.randomUUID();

    const job = {
        id: id,
        message: message.trim(),
        status: "queued",
        reply: null,
        createdAt: Date.now()
    };

    jobs.set(id, job);
    queue.push(id);

    res.status(202).json({
        ok: true,
        id: id,
        status: "queued"
    });
});

// Termux agent asks for the next message
app.get("/api/agent/next", authorized, (req, res) => {
    cleanOldJobs();

    while (queue.length > 0) {
        const id = queue.shift();
        const job = jobs.get(id);

        if (job && job.status === "queued") {
            job.status = "processing";

            return res.json({
                job: {
                    id: job.id,
                    message: job.message
                }
            });
        }
    }

    res.json({ job: null });
});

// Termux agent submits the AI reply
app.post("/api/agent/reply", authorized, (req, res) => {
    const id = req.body && req.body.id;
    const reply = req.body && req.body.reply;

    if (typeof id !== "string" || typeof reply !== "string") {
        return res.status(400).json({
            error: "id and reply are required"
        });
    }

    const job = jobs.get(id);

    if (!job) {
        return res.status(404).json({
            error: "Job not found"
        });
    }

    if (job.status !== "processing") {
        return res.status(409).json({
            error: "Job is not processing"
        });
    }

    job.reply = reply;
    job.status = "done";
    job.completedAt = Date.now();

    res.json({
        ok: true,
        id: id,
        status: "done"
    });
});

// App checks the reply
app.get("/api/chat/:id", authorized, (req, res) => {
    cleanOldJobs();

    const job = jobs.get(req.params.id);

    if (!job) {
        return res.status(404).json({
            error: "Job not found"
        });
    }

    res.json({
        id: job.id,
        status: job.status,
        reply: job.status === "done" ? job.reply : null
    });
});

app.listen(PORT, "0.0.0.0", () => {
    console.log("MBLUE AI server running on port " + PORT);
});
      
