import express from 'express';
import mysql from 'mysql2/promise';
import cors from 'cors';
import dotenv from 'dotenv';
dotenv.config();

const app = express();
app.use(cors({
    origin: ['https://lessonscope.vercel.app', 'http://localhost:5174', 'http://127.0.0.1:42457'],
    credentials: true
}));
app.use(express.json());

// Serve static files from dist folder in production
app.use(express.static('dist'));

// ─── Database connection with error handling ───
let pool;
try {
    pool = mysql.createPool({
        host: process.env.DB_HOST,
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        database: process.env.DB_NAME,
        port: parseInt(process.env.DB_PORT) || 3306,
        waitForConnections: true,
        connectionLimit: 10,
        queueLimit: 0,
        ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
        connectTimeout: 10000
    });
} catch (error) {
    console.error('Database pool creation error:', error);
}

const safeJSON = (str) => {
    if (!str) return null;
    try { return typeof str === 'object' ? str : JSON.parse(str); } catch (e) { return null; }
};

// Error handling middleware
app.use((err, req, res, next) => {
    console.error('API Error:', err);
    res.status(500).json({
        error: 'Internal Server Error',
        message: err.message,
        timestamp: new Date().toISOString(),
        path: req.path
    });
});

// Request logging middleware
app.use((req, res, next) => {
    console.log(`${new Date().toISOString()} - ${req.method} ${req.path}`, req.query);
    next();
});

// ───────────────────────────────────────────────────────────
// API HEALTH & DOCUMENTATION ENDPOINTS
// ───────────────────────────────────────────────────────────
app.get('/', (req, res) => {
    res.json({
        name: 'LessonScope Dashboard API',
        version: '1.0.0',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        endpoints: {
            health: '/health',
            meetings: '/api/meetings',
            meetingIds: '/api/meeting-ids',
            dashboard: '/api/dashboard/:classId',
            docs: '/docs'
        },
        documentation: 'https://github.com/abhiram-120/lessonscope'
    });
});

app.get('/health', async (req, res) => {
    try {
        // Test database connection
        await pool.query('SELECT 1');
        
        res.json({
            status: 'healthy',
            timestamp: new Date().toISOString(),
            services: {
                database: 'connected',
                api: 'running'
            },
            uptime: process.uptime()
        });
    } catch (error) {
        res.status(500).json({
            status: 'unhealthy',
            timestamp: new Date().toISOString(),
            error: error.message,
            services: {
                database: 'disconnected',
                api: 'running'
            }
        });
    }
});

app.get('/docs', (req, res) => {
    res.json({
        title: 'LessonScope Dashboard API Documentation',
        version: '1.0.0',
        description: 'API endpoints for the LessonScope dashboard application',
        baseUrl: req.protocol + '://' + req.get('host'),
        endpoints: [
            {
                path: '/api/meetings',
                method: 'GET',
                description: 'Get list of meetings with filtering options',
                parameters: {
                    from: 'string (YYYY-MM-DD) - Start date filter (default: 2026-02-19)',
                    to: 'string (YYYY-MM-DD) - End date filter (optional)',
                    meeting_id: 'string - Filter by specific meeting ID (optional)',
                    search: 'string - Search by student name, teacher name, or class ID (optional)'
                },
                example: '/api/meetings?from=2026-02-19&to=2026-02-20&search=Teacher',
                response: {
                    meetings: 'Array of meeting objects',
                    fields: ['classes_id', 'zoom_meeting_id', 'teacher_name', 'student_name', 'meeting_start', 'meeting_end', 'queue_status', 'request_id']
                }
            },
            {
                path: '/api/meeting-ids',
                method: 'GET',
                description: 'Get list of all available meeting IDs for dropdown',
                response: 'Array of meeting ID strings'
            },
            {
                path: '/api/dashboard/:classId',
                method: 'GET',
                description: 'Get detailed analysis for a specific class',
                parameters: {
                    classId: 'number - The ID of the class to analyze'
                },
                response: {
                    class_id: 'number',
                    meeting_id: 'string',
                    meeting_start: 'string',
                    meeting_end: 'string',
                    student: 'object',
                    teacher: 'object',
                    analysis: 'object - Detailed AI analysis including scores, feedback, topics, etc.',
                    raw_analysis: 'object - Raw response data'
                }
            }
        ],
        filters: {
            dateRange: 'Filter meetings by date range. Default starts from 2026-02-19.',
            meetingId: 'Filter by specific meeting ID using dropdown.',
            search: 'Text search across student names, teacher names, and class IDs.',
            noDuplicates: 'API automatically removes duplicate entries.'
        },
        features: [
            'CORS enabled for production and development',
            'Database connection pooling',
            'Error handling and logging',
            'Duplicate prevention',
            'Comprehensive filtering options'
        ]
    });
});

// ───────────────────────────────────────────────────────────
// GET /api/meetings  — Fast meeting list with date/meeting_id filters
// PERFORMANCE: queries llm_intake_queue directly, no heavy view scan
// Date starts from 2026-02-18 per boss instruction
// ───────────────────────────────────────────────────────────
app.get('/api/meetings', async (req, res) => {
    try {
        let { from, to, meeting_id, student, teacher, page = 1, limit = 100 } = req.query;

        if (!to) to = '2026-12-31 23:59:59';
        else to = to + ' 23:59:59';
        if (!from) from = '2026-02-18';
        else from = from;

        const pageNum = parseInt(page) || 1;
        const limitNum = parseInt(limit) || 100;
        const offset = (pageNum - 1) * limitNum;

        const conditions = ['c.meeting_start IS NOT NULL'];
        const params = [];

        conditions.push('c.meeting_start >= ?');
        params.push(from + ' 00:00:00');
        conditions.push('c.meeting_start <= ?');
        params.push(to);

        if (meeting_id) {
            conditions.push('c.zoom_meeting_id = ?');
            params.push(meeting_id);
        }

        if (student) {
            conditions.push('su.full_name LIKE ?');
            params.push(`%${student}%`);
        }

        if (teacher) {
            conditions.push('tu.full_name = ?');
            params.push(teacher);
        }

        const where = 'WHERE ' + conditions.join(' AND ');

        // Get total count for pagination
        const [countResult] = await pool.query(`
            SELECT COUNT(*) as total
            FROM classes c
            LEFT JOIN users tu ON c.teacher_id  = tu.id
            LEFT JOIN users su ON c.student_id  = su.id
            LEFT JOIN llm_intake_queue iq ON c.zoom_meeting_id = iq.zoom_meeting_id
            LEFT JOIN llm_requests     r  ON iq.request_id = r.id
            ${where}
        `, params);

        const total = countResult[0].total;
        const totalPages = Math.ceil(total / limitNum);

        // Get paginated results
        const [rows] = await pool.query(`
            SELECT
                c.id          AS classes_id,
                c.zoom_meeting_id,
                c.meeting_start,
                c.meeting_end,
                tu.full_name  AS teacher_name,
                su.full_name  AS student_name,
                MIN(iq.status) AS queue_status,
                MIN(r.id) AS request_id
            FROM classes c
            LEFT JOIN users tu ON c.teacher_id  = tu.id
            LEFT JOIN users su ON c.student_id  = su.id
            LEFT JOIN llm_intake_queue iq ON c.zoom_meeting_id = iq.zoom_meeting_id
            LEFT JOIN llm_requests     r  ON iq.request_id = r.id
            LEFT JOIN llm_responses    lr ON r.id = lr.request_id
            ${where}
            GROUP BY c.id, c.zoom_meeting_id, c.meeting_start, c.meeting_end, tu.full_name, su.full_name
            ORDER BY c.meeting_start DESC
            LIMIT ? OFFSET ?
        `, [...params, limitNum, offset]);

        res.json({ 
            meetings: rows,
            pagination: {
                currentPage: pageNum,
                totalPages: totalPages,
                totalRecords: total,
                hasNextPage: pageNum < totalPages,
                hasPrevPage: pageNum > 1
            }
        });
    } catch (error) {
        console.error('Meetings Error:', error);
        res.status(500).json({ error: 'Internal Server Error', message: error.message });
    }
});

// ───────────────────────────────────────────────────────────
// GET /api/meeting-ids  — Distinct zoom_meeting_ids for filter dropdown
// ───────────────────────────────────────────────────────────
app.get('/api/meeting-ids', async (req, res) => {
    try {
        const [rows] = await pool.query(`
            SELECT DISTINCT zoom_meeting_id
            FROM classes
            WHERE zoom_meeting_id IS NOT NULL
            ORDER BY zoom_meeting_id
            LIMIT 300
        `);
        res.json(rows.map(r => r.zoom_meeting_id));
    } catch (error) {
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// ───────────────────────────────────────────────────────────
// GET /api/teachers  — Get teachers with meeting counts within date range
// ───────────────────────────────────────────────────────────
app.get('/api/teachers', async (req, res) => {
    try {
        let { from, to } = req.query;

        if (!to) to = '2026-12-31 23:59:59';
        else to = to + ' 23:59:59';
        if (!from) from = '2026-02-18';
        else from = from;

        const [rows] = await pool.query(`
            SELECT 
                tu.full_name as name,
                COUNT(DISTINCT c.id) as count
            FROM classes c
            LEFT JOIN users tu ON c.teacher_id = tu.id
            WHERE c.meeting_start >= ? AND c.meeting_start <= ?
            AND tu.full_name IS NOT NULL
            GROUP BY tu.full_name
            ORDER BY tu.full_name ASC
            LIMIT 500
        `, [from + ' 00:00:00', to]);

        res.json({ teachers: rows });
    } catch (error) {
        console.error('Teachers Error:', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// ───────────────────────────────────────────────────────────
// GET /api/students  — Get students with meeting counts within date range
// ───────────────────────────────────────────────────────────
app.get('/api/students', async (req, res) => {
    try {
        let { from, to } = req.query;

        if (!to) to = '2026-12-31 23:59:59';
        else to = to + ' 23:59:59';
        if (!from) from = '2026-02-18';
        else from = from;

        const [rows] = await pool.query(`
            SELECT 
                su.full_name as name,
                COUNT(DISTINCT c.id) as count
            FROM classes c
            LEFT JOIN users su ON c.student_id = su.id
            WHERE c.meeting_start >= ? AND c.meeting_start <= ?
            AND su.full_name IS NOT NULL
            GROUP BY su.full_name
            ORDER BY su.full_name ASC
            LIMIT 500
        `, [from + ' 00:00:00', to]);

        res.json({ students: rows });
    } catch (error) {
        console.error('Students Error:', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// ───────────────────────────────────────────────────────────
// GET /api/dashboard/:classId  — Full analysis for a specific class
// Join chain: classes → llm_intake_queue (zoom_meeting_id) → llm_requests → llm_responses + llm_audio_analyses
// ───────────────────────────────────────────────────────────
app.get('/api/dashboard/:classId', async (req, res) => {
    const { classId } = req.params;
    try {
        // 1. Get base class info + teacher/student names
        const [classRows] = await pool.query(`
            SELECT
                c.id, c.zoom_meeting_id, c.meeting_start, c.meeting_end,
                tu.full_name AS teacher_name,
                su.full_name AS student_name
            FROM classes c
            LEFT JOIN users tu ON c.teacher_id = tu.id
            LEFT JOIN users su ON c.student_id = su.id
            WHERE c.id = ?
            LIMIT 1
        `, [classId]);

        if (classRows.length === 0) {
            return res.status(404).json({ error: 'Class not found' });
        }

        const cls = classRows[0];

        // 2. Get analysis via proven join chain
        const [analysisRows] = await pool.query(`
            SELECT
                la.*,
                lr.raw_response,
                iq.audio_url,
                iq.status AS queue_status,
                r.id      AS request_id
            FROM llm_intake_queue iq
            JOIN llm_requests     r   ON iq.request_id   = r.id
            JOIN llm_responses    lr  ON r.id             = lr.request_id
            JOIN llm_audio_analyses la ON r.id            = la.job_id
            WHERE iq.zoom_meeting_id = ?
            LIMIT 1
        `, [cls.zoom_meeting_id]);

        // 3. If no analysis found, also try getting just the queue status
        let queueStatus = null;
        if (analysisRows.length === 0) {
            const [qRows] = await pool.query(
                `SELECT status FROM llm_intake_queue WHERE zoom_meeting_id = ? LIMIT 1`,
                [cls.zoom_meeting_id]
            );
            queueStatus = qRows[0]?.status || 'NOT_QUEUED';
        }

        const analysisRow = analysisRows[0] || null;
        const rawAnalysis = safeJSON(analysisRow?.raw_response);

        // 4. Pull all raw_analysis sub-sections for frontend
        const la = rawAnalysis?.lesson_analysis || {};
        const sp = rawAnalysis?.student_performance || {};
        const tp = rawAnalysis?.teacher_performance || {};
        const meta = rawAnalysis?.metadata || {};
        // Compute duration from meeting times
        let durationMin = null;
        if (cls.meeting_start && cls.meeting_end) {
            const diffMs = new Date(cls.meeting_end) - new Date(cls.meeting_start);
            if (diffMs > 0) durationMin = Math.round(diffMs / 60000);
        }
        if (!durationMin && analysisRow?.recording_duration) durationMin = analysisRow.recording_duration;

        // Build full response - ALL fields from raw_response + structured data
        // Extract audio_url from llm_intake_queue
        const audioUrl = analysisRow?.audio_url || null;
        
        const data = {
            // ── Meeting info
            class_id: cls.id,
            meeting_id: cls.zoom_meeting_id,
            meeting_start: cls.meeting_start,
            meeting_end: cls.meeting_end,
            audio_url: audioUrl,
            recording_duration_min: durationMin,
            queue_status: analysisRow?.queue_status || queueStatus,

            // ── People
            student: { name: cls.student_name || 'Unknown Student' },
            teacher: { name: cls.teacher_name || 'Unknown Teacher' },

            // ── Core metrics (from llm_audio_analyses columns — always mapped)
            analysis: analysisRow ? {
                cefr_level: analysisRow.level || meta.cefr_level || null,
                engagement_level: analysisRow.engagement_level || meta.engagement_level || null,
                student_sentiment: meta.student_sentiment || null,

                // Screen 2: Current learning goal
                focus_summary: la.focus_summary || analysisRow.general_comment || null,
                lesson_summary: analysisRow.summary || la.detailed_transcript_summary || null,
                detailed_transcript: la.detailed_transcript_summary || null,

                // Scores (Screen 1: Skill Snapshot)
                scores: {
                    grammar: analysisRow.grammar_score ?? sp.scores?.grammar ?? null,
                    vocabulary: analysisRow.vocabulary_score ?? sp.scores?.vocabulary ?? null,
                    fluency: analysisRow.fluency_score ?? sp.scores?.fluency ?? null,
                },

                // Feedback text (Screen 1: Skill Snapshot detail)
                grammar_feedback: analysisRow.grammar_feedback || sp.feedback_text?.grammar_review || null,
                vocabulary_feedback: analysisRow.vocabulary_feedback || sp.feedback_text?.vocabulary_review || null,
                pronunciation_feedback: analysisRow.pronunciation_feedback || sp.feedback_text?.pronunciation_review || null,

                // Screen 2: Topics, Grammar Points, Vocabulary
                topics: safeJSON(analysisRow.topics) || la.topics_covered || [],
                grammar_points: safeJSON(analysisRow.grammar_points) || la.learned_content?.grammar_points || [],
                vocabulary_words: safeJSON(analysisRow.vocabulary_words) || la.learned_content?.vocabulary_list || [],

                // Gap Analysis (from raw_analysis.lesson_analysis.gap_analysis)
                gap_analysis: la.gap_analysis || null,

                // Fossilized Errors
                fossilized_errors: la.fossilized_error_warnings || [],

                // Upcoming focus
                teacher_planned_next_step: tp.teacher_planned_next_step || null,
                ai_suggested_syllabus: tp.ai_suggested_syllabus || null,

                // Teacher metrics (all fields together for easy access)
                teacher_performance: {
                    talking_time_ratio: tp.talking_time_ratio || null,
                    instruction_clarity_score: tp.instruction_clarity_score ?? null,
                    correction_quality: tp.correction_quality || null,
                    teacher_planned_next_step: tp.teacher_planned_next_step || null,
                    ai_suggested_syllabus: tp.ai_suggested_syllabus || null,
                },

                // Gamification (6 types)
                gamification: rawAnalysis?.gamification || null,
            } : null,

            // Raw payload for debugging
            raw_analysis: rawAnalysis,
        };

        res.json(data);

    } catch (error) {
        console.error('Dashboard Error:', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Catch-all route: serve index.html for frontend (SPA)
app.get('*', (req, res) => {
    res.sendFile('index.html', { root: 'dist' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});

// Global error handler
process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err);
});
process.on('unhandledRejection', (err) => {
    console.error('Unhandled Rejection:', err);
});
