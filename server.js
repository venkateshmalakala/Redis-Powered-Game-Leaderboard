const express = require('express');
const { createClient } = require('redis');
const { v4: uuidv4 } = require('uuid');

const app = express();
app.use(express.json());

const PORT = process.env.API_PORT || 3000;
const REDIS_URL = process.env.REDIS_URL || 'redis://redis:6379';

// Main Redis client
const redis = createClient({ url: REDIS_URL });
// Sub Redis client for SSE
const subscriber = redis.duplicate();

redis.on('error', err => console.error('Redis Client Error', err));
subscriber.on('error', err => console.error('Redis Subscriber Error', err));

(async () => {
    await redis.connect();
    await subscriber.connect();
    console.log('Connected to Redis');
})();

// Health Check
app.get('/health', (req, res) => {
    res.status(200).send('OK');
});

// Create Session Endpoint
app.post('/api/sessions', async (req, res) => {
    const { userId, ipAddress, deviceType } = req.body;
    if (!userId) return res.status(400).json({ error: "userId is required" });

    const sessionId = uuidv4();
    const sessionKey = `session:${sessionId}`;
    const userSessionsKey = `user_sessions:${userId}`;
    const now = new Date().toISOString();

    // Lua script to invalidate old sessions, then add new session
    const luaScript = `
        local userSessionsKey = KEYS[1]
        local newSessionKey = KEYS[2]
        
        -- Delete old sessions
        local oldSessions = redis.call('SMEMBERS', userSessionsKey)
        for i, sid in ipairs(oldSessions) do
            redis.call('DEL', 'session:' .. sid)
        end
        redis.call('DEL', userSessionsKey)
        
        -- Add new session
        redis.call('HSET', newSessionKey, 'userId', ARGV[1], 'createdAt', ARGV[2], 'lastActive', ARGV[2], 'ipAddress', ARGV[3], 'deviceType', ARGV[4])
        redis.call('EXPIRE', newSessionKey, 1800)
        redis.call('SADD', userSessionsKey, ARGV[5])
        
        return 1
    `;

    try {
        await redis.eval(
            luaScript,
            {
                keys: [userSessionsKey, sessionKey],
                arguments: [userId, now, ipAddress || '', deviceType || '', sessionId]
            }
        );

        res.status(201).json({ sessionId });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: "Internal Server Error" });
    }
});

// Update Score on Leaderboard
app.post('/api/leaderboard/scores', async (req, res) => {
    const { playerId, points } = req.body;
    if (!playerId || points === undefined) return res.status(400).json({ error: "playerId and points required" });

    try {
        const newScore = await redis.zIncrBy('leaderboard:global', points, playerId);
        
        // Broadcast the update
        await redis.publish('game-events', JSON.stringify({
            event: 'leaderboard_updated',
            data: { playerId, newScore: parseFloat(newScore) }
        }));

        res.status(200).json({ playerId, newScore: parseFloat(newScore) });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: "Internal Server Error" });
    }
});

// Get Top Players
app.get('/api/leaderboard/top/:count', async (req, res) => {
    const count = parseInt(req.params.count) || 10;
    try {
        const results = await redis.zRangeWithScores('leaderboard:global', 0, count - 1, { REV: true });
        const topPlayers = results.map((item, index) => ({
            rank: index + 1,
            playerId: item.value,
            score: item.score
        }));
        res.status(200).json(topPlayers);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: "Internal Server Error" });
    }
});

// Get Player Rank and Context
app.get('/api/leaderboard/player/:playerId', async (req, res) => {
    const { playerId } = req.params;
    try {
        const score = await redis.zScore('leaderboard:global', playerId);
        if (score === null) {
            return res.status(404).json({ error: "Player not found" });
        }

        const rank0Indexed = await redis.zRevRank('leaderboard:global', playerId);
        const rank = rank0Indexed + 1;
        const totalPlayers = await redis.zCard('leaderboard:global');
        const percentile = ((totalPlayers - rank) / totalPlayers) * 100;

        // Nearby players
        const startAbove = Math.max(0, rank0Indexed - 2);
        const endAbove = Math.max(0, rank0Indexed - 1);
        
        const startBelow = rank0Indexed + 1;
        const endBelow = Math.min(totalPlayers - 1, rank0Indexed + 2);

        let above = [];
        if (rank0Indexed > 0) {
            const aboveResults = await redis.zRangeWithScores('leaderboard:global', startAbove, endAbove, { REV: true });
            above = aboveResults.map((item, idx) => ({
                rank: startAbove + idx + 1,
                playerId: item.value,
                score: item.score
            }));
        }

        let below = [];
        if (rank0Indexed < totalPlayers - 1) {
            const belowResults = await redis.zRangeWithScores('leaderboard:global', startBelow, endBelow, { REV: true });
            below = belowResults.map((item, idx) => ({
                rank: startBelow + idx + 1,
                playerId: item.value,
                score: item.score
            }));
        }

        res.status(200).json({
            playerId,
            score: parseFloat(score),
            rank,
            percentile: parseFloat(percentile.toFixed(2)),
            nearbyPlayers: { above, below }
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: "Internal Server Error" });
    }
});

// Game Submit
app.post('/api/game/submit', async (req, res) => {
    const { gameId, roundId, playerId, answer } = req.body;
    if (!gameId || !roundId || !playerId || !answer) {
        return res.status(400).json({ error: "Missing required fields" });
    }

    const roundKey = `game_round:${gameId}:${roundId}`;
    const submissionsKey = `submissions:${gameId}:${roundId}`;
    const leaderboardKey = 'leaderboard:global';
    const currentTime = Date.now();
    const points = 10; // Let's award 10 points for submission

    const luaScript = `
        local roundKey = KEYS[1]
        local submissionsKey = KEYS[2]
        local leaderboardKey = KEYS[3]
        
        local currentTime = tonumber(ARGV[1])
        local playerId = ARGV[2]
        local points = tonumber(ARGV[3])
        
        local roundEndTime = redis.call('HGET', roundKey, 'endTime')
        if roundEndTime and currentTime > tonumber(roundEndTime) then
            return '{"status": "ERROR", "code": "ROUND_EXPIRED"}'
        end
        
        local isDuplicate = redis.call('SISMEMBER', submissionsKey, playerId)
        if isDuplicate == 1 then
            return '{"status": "ERROR", "code": "DUPLICATE_SUBMISSION"}'
        end
        
        redis.call('SADD', submissionsKey, playerId)
        local newScore = redis.call('ZINCRBY', leaderboardKey, points, playerId)
        
        return '{"status": "SUCCESS", "newScore": ' .. newScore .. '}'
    `;

    try {
        const resultStr = await redis.eval(
            luaScript,
            {
                keys: [roundKey, submissionsKey, leaderboardKey],
                arguments: [currentTime.toString(), playerId, points.toString()]
            }
        );

        const result = JSON.parse(resultStr);

        if (result.status === 'ERROR') {
            if (result.code === 'DUPLICATE_SUBMISSION') {
                return res.status(400).json(result);
            } else if (result.code === 'ROUND_EXPIRED') {
                return res.status(403).json(result);
            }
            return res.status(400).json(result);
        }

        res.status(200).json(result);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: "Internal Server Error" });
    }
});

// SSE Endpoint
app.get('/api/events', async (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const listener = (message, channel) => {
        try {
            const parsed = JSON.parse(message);
            if (parsed.event && parsed.data) {
                res.write(`event: ${parsed.event}\n`);
                res.write(`data: ${JSON.stringify(parsed.data)}\n\n`);
            }
        } catch (e) {
            console.error('Failed to parse SSE message', e);
        }
    };

    subscriber.subscribe('game-events', listener);

    req.on('close', () => {
        subscriber.unsubscribe('game-events', listener);
    });
});

// Admin Get User Sessions
app.get('/api/admin/sessions/user/:userId', async (req, res) => {
    const { userId } = req.params;
    const userSessionsKey = `user_sessions:${userId}`;

    try {
        const sessionIds = await redis.sMembers(userSessionsKey);
        const sessions = [];

        for (const sid of sessionIds) {
            const sessionData = await redis.hGetAll(`session:${sid}`);
            if (Object.keys(sessionData).length > 0) {
                sessions.push({
                    sessionId: sid,
                    ...sessionData
                });
            } else {
                // Cleanup orphaned IDs
                await redis.sRem(userSessionsKey, sid);
            }
        }

        res.status(200).json(sessions);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: "Internal Server Error" });
    }
});

// Admin Delete Session
app.delete('/api/admin/sessions/:sessionId', async (req, res) => {
    const { sessionId } = req.params;
    const sessionKey = `session:${sessionId}`;

    try {
        const userId = await redis.hGet(sessionKey, 'userId');
        if (userId) {
            const userSessionsKey = `user_sessions:${userId}`;
            await redis.sRem(userSessionsKey, sessionId);
            await redis.del(sessionKey);
            res.status(204).send();
        } else {
            // Might be already expired or doesn't exist
            res.status(204).send();
        }
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: "Internal Server Error" });
    }
});

app.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
});
