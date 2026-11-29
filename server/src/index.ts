import cors from 'cors';
import dotenv from 'dotenv';
import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import nodemailer from 'nodemailer';
import mysql from 'mysql2/promise';
import type { RowDataPacket } from 'mysql2/promise';
import type { ResultSetHeader } from 'mysql2/promise';
import { parse } from 'csv-parse/sync';
import sharp from 'sharp';

dotenv.config();

const app = express();
const port = process.env.PORT ?? 5000;
const jwtSecret = process.env.JWT_SECRET;

const defaultAllowedOrigins = [
	'https://app.northallertonrepaircafe.org.uk',
	'https://northallertonrepaircafe.org.uk',
	'http://localhost:5173',
];

const normalizeOrigin = (origin: string): string => origin.trim().replace(/\/+$/, '');

const allowedOrigins = new Set(
	(process.env.CLIENT_ORIGIN
		? process.env.CLIENT_ORIGIN.split(',')
		: defaultAllowedOrigins
	)
		.map((origin) => origin.trim())
		.filter((origin) => origin.length > 0)
		.map(normalizeOrigin),
);

app.use(
	cors({
		origin(origin, callback) {
			if (!origin) {
				callback(null, true);
				return;
			}

			const normalizedOrigin = normalizeOrigin(origin);
			if (allowedOrigins.has(normalizedOrigin)) {
				callback(null, true);
				return;
			}

			callback(new Error(`CORS origin not allowed: ${origin}`));
		},
	}),
);
app.use(express.json());

const getRequiredEnv = (name: string): string => {
	const value = process.env[name];

	if (!value) {
		throw new Error(`Missing required environment variable: ${name}`);
	}

	return value;
};

// 1. Declare the pool variable globally so your route endpoints can access it
let pool: mysql.Pool;

try {
    console.log("Validating environment keys and building database pool...");

    pool = mysql.createPool({
        host: getRequiredEnv('DB_HOST'),
        user: getRequiredEnv('DB_USER'),
        password: getRequiredEnv('DB_PASSWORD'),
        database: getRequiredEnv('DB_NAME'),
        waitForConnections: true,
        connectionLimit: 10,
    });

    console.log("Database connection pool initialized successfully.");
} catch (error: any) {
    // 2. This intercepts the "Missing required environment variable" error 
    // and explicitly surfaces it to Hostinger hPanel logs.
    console.error("❌ FATAL STARTUP ERROR:", error.message || error);
    
    // Terminate the process cleanly so the system registers the failure state
    process.exit(1);
}

type LookupGroup = 'source' | 'venue' | 'section' | 'repairer';

interface RepairPayload {
	rp_uid: number;
	rp_event: number;
	rp_item: string;
	rp_problem: string;
	rp_section: number;
	rp_source: number;
	rp_repairer: number;
	rp_tryfix: number;
	rp_fixed: number;
	rp_comments: string;
}

interface LookupRow extends RowDataPacket {
	lookup_id: number;
	lk_group: string;
	lk_name: string;
	lk_seq: number;
	lk_header: number;
}

interface EventRow extends RowDataPacket {
	event_id: number;
	ev_date: string;
	ev_venue: number;
	ev_comment: string;
	venue_name: string | null;
}

interface EventSummaryRow extends RowDataPacket {
	event_id: number;
	ev_date: string;
	venue_name: string | null;
	total_repairs: number;
	fixed_repairs: number;
}

interface RepairRow extends RowDataPacket {
	repair_id: number;
	rp_uid: number;
	rp_event: number;
	rp_item: string;
	rp_problem: string;
	rp_section: number;
	rp_source: number;
	rp_repairer: number;
	rp_tryfix: number;
	rp_fixed: number;
	rp_comments: string;
	rp_image: string | null;
	event_date: string;
	event_comment: string;
	venue_id: number;
	venue_name: string | null;
	section_name: string | null;
	source_name: string | null;
	repairer_name: string | null;
}

interface MaxUidRow extends RowDataPacket {
	max_uid: number | null;
}

interface RepairImageRow extends RowDataPacket {
	repair_id: number;
	rp_image: string | null;
}

interface CsvRepairRow {
	rp_uid: string;
	rp_event: string;
	rp_item: string;
	rp_problem: string;
	rp_section: string;
	rp_tryfix: string;
	rp_fixed: string;
	rp_source: string;
	rp_comment: string;
}

interface EventDateRow extends RowDataPacket {
	event_id: number;
	ev_date: string;
}

interface LookupCreateRow extends RowDataPacket {
	next_lookup_id: number;
	next_seq: number;
}

interface LoguserRow extends RowDataPacket {
	loguser_id: number;
	lu_email: string;
	lu_name: string;
	lu_password: string;
	lu_admin: number;
}

interface PasswordResetTokenRow extends RowDataPacket {
	user_id: number;
}

interface PasswordResetUserRow extends RowDataPacket {
	loguser_id: number;
	lu_email: string;
}

interface AuthClaims {
	userId: number;
	email: string;
	isAdmin: boolean;
}

interface AuthenticatedRequest extends express.Request {
	auth?: AuthClaims;
}

const defaultCsvImportPath = path.resolve(__dirname, '..', '..', 'client', 'src', 'assets', 'NRC Repairs Log - Repairs.csv');
const configuredCsvImportPath = process.env.REPAIRS_CSV_IMPORT_PATH;
const csvImportPath = configuredCsvImportPath
	? path.isAbsolute(configuredCsvImportPath)
		? configuredCsvImportPath
		: path.resolve(__dirname, '..', '..', configuredCsvImportPath)
	: defaultCsvImportPath;
const imageDirectory = process.env.REPAIR_IMAGE_DIR
	? path.resolve(process.env.REPAIR_IMAGE_DIR)
	: path.resolve(__dirname, '..', 'uploads', 'repair-images');
const imageSizeLimit = 5 * 1024 * 1024;

const parseIntParam = (value: string | undefined, fallback?: number): number | undefined => {
	if (value === undefined) {
		return fallback;
	}

	const parsed = Number.parseInt(value, 10);
	return Number.isNaN(parsed) ? undefined : parsed;
};

const isValidEventDate = (date: string): boolean => {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < '1000-01-01') return false;
	const parsed = new Date(`${date}T00:00:00Z`);
	return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
};

const parseCsvBoolean = (value: string): number => {
	const normalized = value.trim().toLowerCase();
	if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'y') {
		return 1;
	}

	return 0;
};

const parseCsvDate = (value: string): string | null => {
	const trimmed = value.trim();
	if (!trimmed) {
		return null;
	}

	const dmyMatch = trimmed.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
	if (dmyMatch) {
		const [, day, month, year] = dmyMatch;
		return `${year}-${month}-${day}`;
	}

	const ymdMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
	if (ymdMatch) {
		const [, year, month, day] = ymdMatch;
		return `${year}-${month}-${day}`;
	}

	return null;
};

const normalizeLookupName = (value: string): string => value.trim();

let passwordResetTableInitialized: Promise<void> | null = null;

const ensurePasswordResetTable = async (): Promise<void> => {
	if (!passwordResetTableInitialized) {
		passwordResetTableInitialized = pool.query(`
			CREATE TABLE IF NOT EXISTS password_reset_tokens (
				user_id BIGINT NOT NULL,
				token_hash CHAR(64) NOT NULL,
				expires_at DATETIME NOT NULL,
				created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
				PRIMARY KEY (token_hash),
				INDEX password_reset_user_id (user_id),
				INDEX password_reset_expires_at (expires_at)
			)
		`).then(() => undefined);
	}

	try {
		await passwordResetTableInitialized;
	} catch (error) {
		passwordResetTableInitialized = null;
		throw error;
	}
};

app.get('/api/health', async (_req, res) => {
	try {
		await pool.query('SELECT 1');
		res.json({ ok: true });
	} catch {
		res.status(500).json({ ok: false });
	}
});

app.post('/api/auth/login', async (req, res, next) => {
	const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
	const password = typeof req.body?.password === 'string' ? req.body.password : '';

	if (!email || !password) {
		res.status(400).json({ message: 'Email and password are required.' });
		return;
	}

	if (!jwtSecret) {
		res.status(500).json({ message: 'Authentication is not configured.' });
		return;
	}

	try {
		const [rows] = await pool.query<LoguserRow[]>(
			'SELECT loguser_id, lu_email, lu_name, lu_password, lu_admin FROM logusers WHERE lu_email = ? LIMIT 1',
			[email],
		);
		const user = rows[0];

		if (!user || !(await bcrypt.compare(password, user.lu_password))) {
			res.status(401).json({ message: 'Invalid email or password.' });
			return;
		}

		const token = jwt.sign(
			{ userId: user.loguser_id, email: user.lu_email, name: user.lu_name, isAdmin: Boolean(user.lu_admin) },
			jwtSecret,
			{ expiresIn: '8h' },
		);

		res.json({ token, user: { email: user.lu_email, luName: user.lu_name, isAdmin: Boolean(user.lu_admin) } });
	} catch (error) {
		next(error);
	}
});

app.post('/api/auth/request-password-reset', async (req, res, next) => {
	const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
	if (!email) {
		res.status(400).json({ message: 'Email is required.' });
		return;
	}

	const smtpHost = process.env.SMTP_HOST;
	const smtpPort = Number(process.env.SMTP_PORT);
	const smtpUser = process.env.SMTP_USER;
	const smtpPassword = process.env.SMTP_PASSWORD;
	const emailFrom = process.env.EMAIL_FROM;
	const clientUrl = process.env.CLIENT_URL;
	if (
		!smtpHost
		|| !Number.isInteger(smtpPort)
		|| smtpPort < 1
		|| smtpPort > 65535
		|| !emailFrom
		|| !clientUrl
		|| Boolean(smtpUser) !== Boolean(smtpPassword)
	) {
		res.status(503).json({ message: 'Password reset email is not configured.' });
		return;
	}

	try {
		await ensurePasswordResetTable();
		const [users] = await pool.query<PasswordResetUserRow[]>(
			'SELECT loguser_id, lu_email FROM logusers WHERE lu_email = ? LIMIT 1',
			[email],
		);
		const user = users[0];

		if (user) {
			const token = randomBytes(32).toString('base64url');
			const tokenHash = createHash('sha256').update(token).digest('hex');
			await pool.execute(
				'DELETE FROM password_reset_tokens WHERE user_id = ?',
				[user.loguser_id],
			);
			await pool.execute(
				'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 30 MINUTE))',
				[user.loguser_id, tokenHash],
			);

			const resetUrl = new URL(clientUrl);
			resetUrl.searchParams.set('resetToken', token);
			const mailer = nodemailer.createTransport({
				host: smtpHost,
				port: smtpPort,
				secure: process.env.SMTP_SECURE === 'true',
				...(smtpUser && smtpPassword ? { auth: { user: smtpUser, pass: smtpPassword } } : {}),
			});

			try {
				await mailer.sendMail({
					from: emailFrom,
					to: user.lu_email,
					subject: 'Reset your Repair Log password',
					text: `A password reset was requested for your Repair Log account. Use this link within 30 minutes to choose a new password:\n\n${resetUrl.toString()}\n\nIf you did not request this, you can ignore this email.`,
				});
			} catch (error) {
				try {
					await pool.execute('DELETE FROM password_reset_tokens WHERE token_hash = ?', [tokenHash]);
				} catch (cleanupError) {
					console.error('Failed to remove an unsent password reset token.', cleanupError);
				}
				throw error;
			}
		}

		res.json({ message: 'If an account exists for that email, a password reset link has been sent.' });
	} catch (error) {
		next(error);
	}
});

app.post('/api/auth/reset-password', async (req, res, next) => {
	const token = typeof req.body?.token === 'string' ? req.body.token : '';
	const password = typeof req.body?.password === 'string' ? req.body.password : '';

	if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
		res.status(400).json({ message: 'This password reset link is invalid or has expired.' });
		return;
	}
	if (password.length < 12) {
		res.status(400).json({ message: 'Password must be at least 12 characters long.' });
		return;
	}

	try {
		await ensurePasswordResetTable();
		const tokenHash = createHash('sha256').update(token).digest('hex');
		const passwordHash = await bcrypt.hash(password, 12);
		const connection = await pool.getConnection();

		try {
			await connection.beginTransaction();
			const [tokens] = await connection.query<PasswordResetTokenRow[]>(
				'SELECT user_id FROM password_reset_tokens WHERE token_hash = ? AND expires_at > UTC_TIMESTAMP() FOR UPDATE',
				[tokenHash],
			);
			const resetToken = tokens[0];

			if (!resetToken) {
				await connection.rollback();
				res.status(400).json({ message: 'This password reset link is invalid or has expired.' });
				return;
			}

			await connection.execute(
				'UPDATE logusers SET lu_password = ? WHERE loguser_id = ?',
				[passwordHash, resetToken.user_id],
			);
			await connection.execute(
				'DELETE FROM password_reset_tokens WHERE user_id = ?',
				[resetToken.user_id],
			);
			await connection.commit();
			res.json({ message: 'Password updated. You can now sign in.' });
		} catch (error) {
			await connection.rollback();
			throw error;
		} finally {
			connection.release();
		}
	} catch (error) {
		next(error);
	}
});

app.use('/api', (req, res, next) => {
	const authorization = req.header('authorization');
	const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined;

	if (!token) {
		next();
		return;
	}

	if (!jwtSecret) {
		res.status(500).json({ message: 'Authentication is not configured.' });
		return;
	}

	try {
		const claims = jwt.verify(token, jwtSecret);
		if (typeof claims !== 'object' || claims === null || typeof claims.userId !== 'number' || typeof claims.email !== 'string') {
			res.status(401).json({ message: 'Invalid token.' });
			return;
		}

		(req as AuthenticatedRequest).auth = {
			userId: claims.userId,
			email: claims.email,
			isAdmin: claims.isAdmin === true,
		};
		next();
	} catch {
		res.status(401).json({ message: 'Invalid or expired token.' });
	}
});

const requireUser = (adminOnly: boolean) => async (req: express.Request, res: express.Response, next: express.NextFunction) => {
	const auth = (req as AuthenticatedRequest).auth;
	if (!auth) {
		res.status(401).json({ message: adminOnly ? 'Administrator authentication required.' : 'Authentication required.' });
		return;
	}

	try {
		const [rows] = await pool.query<LoguserRow[]>('SELECT loguser_id, lu_admin FROM logusers WHERE loguser_id = ? LIMIT 1', [auth.userId]);
		if (!rows[0]) {
			res.status(401).json({ message: 'Your account no longer exists. Please sign in again.' });
			return;
		}
		if (adminOnly && !rows[0].lu_admin) {
			res.status(403).json({ message: 'Administrator access required.' });
			return;
		}
		next();
	} catch (error) {
		next(error);
	}
};
const requireAuthenticated = requireUser(false);
const requireAdmin = requireUser(true);

const adminId = (value: string | string[] | undefined): number | undefined => {
	if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return undefined;
	const id = Number(value);
	return Number.isSafeInteger(id) ? id : undefined;
};

const parseAdminUser = (body: { lu_name?: unknown; lu_email?: unknown; lu_admin?: unknown }) => {
	const name = typeof body?.lu_name === 'string' ? body.lu_name.trim() : '';
	const email = typeof body?.lu_email === 'string' ? body.lu_email.trim().toLowerCase() : '';
	const isAdmin = body?.lu_admin;
	if (!name || name.length > 255 || email.length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || typeof isAdmin !== 'boolean') return null;
	return { name, email, isAdmin };
};

app.post('/api/admin/users', requireAdmin, async (req, res, next) => {
	const user = parseAdminUser(req.body);
	const password = typeof req.body?.password === 'string' ? req.body.password : '';
	if (!user || password.length < 12 || bcrypt.truncates(password)) {
		res.status(400).json({ message: 'A valid name, email, administrator status and password of at least 12 characters and at most 72 UTF-8 bytes are required.' });
		return;
	}
	try {
		const [existing] = await pool.query<LoguserRow[]>('SELECT loguser_id FROM logusers WHERE lu_email = ? LIMIT 1', [user.email]);
		if (existing.length > 0) {
			res.status(409).json({ message: 'A user with that email already exists.' });
			return;
		}
		const passwordHash = await bcrypt.hash(password, 12);
		const [result] = await pool.execute<ResultSetHeader>(
			'INSERT INTO logusers (lu_name, lu_email, lu_admin, lu_password) VALUES (?, ?, ?, ?)',
			[user.name, user.email, user.isAdmin ? 1 : 0, passwordHash],
		);
		res.status(201).json({ loguser_id: result.insertId, lu_name: user.name, lu_email: user.email, lu_admin: user.isAdmin ? 1 : 0 });
	} catch (error) {
		if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ER_DUP_ENTRY') {
			res.status(409).json({ message: 'A user with that email already exists.' });
			return;
		}
		next(error);
	}
});

app.get('/api/admin/users', requireAdmin, async (_req, res, next) => {
	try {
		const [rows] = await pool.query<LoguserRow[]>(
			'SELECT loguser_id, lu_name, lu_email, lu_admin FROM logusers ORDER BY lu_name, loguser_id',
		);
		res.json(rows);
	} catch (error) {
		next(error);
	}
});

app.put('/api/admin/users/:id', requireAdmin, async (req, res, next) => {
	const id = adminId(req.params.id);
	const user = parseAdminUser(req.body);
	if (!id || !user) {
		res.status(400).json({ message: 'A valid name, email and administrator status are required.' });
		return;
	}
	if (id === (req as AuthenticatedRequest).auth?.userId && !user.isAdmin) {
		res.status(409).json({ message: 'You cannot remove your own administrator access.' });
		return;
	}
	try {
		const [result] = await pool.execute<ResultSetHeader>(
			'UPDATE logusers SET lu_name = ?, lu_email = ?, lu_admin = ? WHERE loguser_id = ?',
			[user.name, user.email, user.isAdmin ? 1 : 0, id],
		);
		if (result.affectedRows === 0) {
			res.status(404).json({ message: 'User not found.' });
			return;
		}
		res.json({ loguser_id: id, lu_name: user.name, lu_email: user.email, lu_admin: user.isAdmin ? 1 : 0 });
	} catch (error) {
		if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ER_DUP_ENTRY') {
			res.status(409).json({ message: 'A user with that email already exists.' });
			return;
		}
		next(error);
	}
});

app.delete('/api/admin/users/:id', requireAdmin, async (req, res, next) => {
	const id = adminId(req.params.id);
	if (!id) {
		res.status(400).json({ message: 'Invalid user id.' });
		return;
	}
	if (id === (req as AuthenticatedRequest).auth?.userId) {
		res.status(409).json({ message: 'You cannot delete your own account.' });
		return;
	}
	try {
		await ensurePasswordResetTable();
		const connection = await pool.getConnection();
		try {
			await connection.beginTransaction();
			const [result] = await connection.execute<ResultSetHeader>('DELETE FROM logusers WHERE loguser_id = ?', [id]);
			if (result.affectedRows === 0) {
				await connection.rollback();
				res.status(404).json({ message: 'User not found.' });
				return;
			}
			await connection.execute('DELETE FROM password_reset_tokens WHERE user_id = ?', [id]);
			await connection.commit();
			res.status(204).send();
		} catch (error) {
			await connection.rollback();
			throw error;
		} finally {
			connection.release();
		}
	} catch (error) {
		next(error);
	}
});

app.get('/api/admin/lookup-groups', requireAdmin, async (_req, res, next) => {
	try {
		const [rows] = await pool.query<LookupRow[]>('SELECT DISTINCT lk_group FROM lookup ORDER BY lk_group');
		res.json(rows.map((row) => row.lk_group));
	} catch (error) {
		next(error);
	}
});

app.get('/api/admin/lookups', requireAdmin, async (req, res, next) => {
	const group = req.query.group;
	if (group !== undefined && typeof group !== 'string') {
		res.status(400).json({ message: 'Invalid lookup group.' });
		return;
	}
	try {
		const [rows] = await pool.query<LookupRow[]>(
			`SELECT lookup_id, lk_group, lk_name, lk_seq, lk_header FROM lookup
			 ${group === undefined ? '' : 'WHERE lk_group = ?'}
			 ORDER BY lk_group, lk_seq, lk_name, lookup_id`,
			group === undefined ? [] : [group],
		);
		res.json(rows);
	} catch (error) {
		next(error);
	}
});

const parseAdminLookup = (body: { lk_group?: unknown; lk_name?: unknown; lk_seq?: unknown; lk_header?: unknown }) => {
	const group = typeof body?.lk_group === 'string' ? body.lk_group.trim() : '';
	const name = typeof body?.lk_name === 'string' ? body.lk_name.trim() : '';
	const seq = body?.lk_seq;
	const header = body?.lk_header;
	if (!group || group.length > 255 || !name || name.length > 255 ||
		typeof seq !== 'number' || !Number.isSafeInteger(seq) || typeof header !== 'boolean') return null;
	return { group, name, seq, header };
};

app.post('/api/admin/lookups', requireAdmin, async (req, res, next) => {
	const lookup = parseAdminLookup(req.body);
	if (!lookup) {
		res.status(400).json({ message: 'A valid group, name, sequence and header status are required.' });
		return;
	}
	try {
		const [rows] = await pool.query<LookupCreateRow[]>('SELECT COALESCE(MAX(lookup_id), 0) + 1 AS next_lookup_id FROM lookup');
		const id = rows[0]?.next_lookup_id;
		if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) throw new Error('Unable to allocate a lookup id.');
		await pool.execute(
			'INSERT INTO lookup (lookup_id, lk_group, lk_name, lk_seq, lk_header) VALUES (?, ?, ?, ?, ?)',
			[id, lookup.group, lookup.name, lookup.seq, lookup.header ? 1 : 0],
		);
		res.status(201).json({ lookup_id: id, lk_group: lookup.group, lk_name: lookup.name, lk_seq: lookup.seq, lk_header: lookup.header ? 1 : 0 });
	} catch (error) {
		if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ER_DUP_ENTRY') {
			res.status(409).json({ message: 'Unable to add lookup because it conflicts with another record. Please retry.' });
			return;
		}
		next(error);
	}
});

const lookupUnreferenced = `
	NOT EXISTS (SELECT 1 FROM event WHERE event.ev_venue = lookup.lookup_id)
	AND NOT EXISTS (SELECT 1 FROM repair WHERE repair.rp_section = lookup.lookup_id
		OR repair.rp_source = lookup.lookup_id OR repair.rp_repairer = lookup.lookup_id)
`;

const lookupNotChanged = async (id: number, res: express.Response): Promise<void> => {
	const [rows] = await pool.query<LookupRow[]>('SELECT lookup_id FROM lookup WHERE lookup_id = ?', [id]);
	if (!rows[0]) {
		res.status(404).json({ message: 'Lookup not found.' });
	} else {
		res.status(409).json({ message: 'This lookup is used by events or repairs and cannot be deleted or moved to another group or made a header.' });
	}
};

app.put('/api/admin/lookups/:id', requireAdmin, async (req, res, next) => {
	const id = adminId(req.params.id);
	const lookup = parseAdminLookup(req.body);
	if (!id || !lookup) {
		res.status(400).json({ message: 'A valid group, name, sequence and header status are required.' });
		return;
	}
	try {
		const [result] = await pool.execute<ResultSetHeader>(
			`UPDATE lookup SET lk_group = ?, lk_name = ?, lk_seq = ?, lk_header = ?
			 WHERE lookup_id = ? AND ((BINARY lk_group = BINARY ? AND (? = 0 OR COALESCE(lk_header, 0) <> 0)) OR (${lookupUnreferenced}))`,
			[lookup.group, lookup.name, lookup.seq, lookup.header ? 1 : 0, id, lookup.group, lookup.header ? 1 : 0],
		);
		if (result.affectedRows === 0) {
			await lookupNotChanged(id, res);
			return;
		}
		res.json({ lookup_id: id, lk_group: lookup.group, lk_name: lookup.name, lk_seq: lookup.seq, lk_header: lookup.header ? 1 : 0 });
	} catch (error) {
		next(error);
	}
});

app.delete('/api/admin/lookups/:id', requireAdmin, async (req, res, next) => {
	const id = adminId(req.params.id);
	if (!id) {
		res.status(400).json({ message: 'Invalid lookup id.' });
		return;
	}
	try {
		const [result] = await pool.execute<ResultSetHeader>(
			`DELETE FROM lookup WHERE lookup_id = ? AND (${lookupUnreferenced})`, [id],
		);
		if (result.affectedRows === 0) {
			await lookupNotChanged(id, res);
			return;
		}
		res.status(204).send();
	} catch (error) {
		next(error);
	}
});

app.get('/api/lookups/:group', async (req, res, next) => {
	const group = req.params.group as LookupGroup;
	const allowedGroups: LookupGroup[] = ['source', 'venue', 'section', 'repairer'];

	if (!allowedGroups.includes(group)) {
		res.status(400).json({ message: 'Invalid lookup group. Use source, venue, section, or repairer.' });
		return;
	}

	try {
		const [rows] = await pool.query<LookupRow[]>(
			`
			SELECT lookup_id, lk_group, lk_name, lk_seq, lk_header
			FROM lookup
			WHERE lk_group = ?
				AND COALESCE(lk_header, 0) = 0
			ORDER BY lk_header DESC, lk_seq ASC, lk_name ASC
			`,
			[group],
		);

		res.json(rows);
	} catch (error) {
		next(error);
	}
});

const parseRepairPayload = (body: unknown): RepairPayload | null => {
	if (!body || typeof body !== 'object') {
		return null;
	}

	const raw = body as Record<string, unknown>;

	const rp_uid = Number(raw.rp_uid ?? 0);
	const rp_event = Number(raw.rp_event);
	const rp_section = Number(raw.rp_section);
	const rp_source = raw.rp_source === '' || raw.rp_source === undefined ? 0 : Number(raw.rp_source);
	const rp_repairer = raw.rp_repairer === '' || raw.rp_repairer === undefined ? 0 : Number(raw.rp_repairer);
	const rp_tryfix = Number(raw.rp_tryfix);
	const rp_fixed = Number(raw.rp_fixed);
	const rp_item = String(raw.rp_item ?? '').trim();
	const rp_problem = String(raw.rp_problem ?? '').trim();
	const rp_comments = String(raw.rp_comments ?? '').trim();

	const hasInvalidNumber =
		(raw.rp_uid !== undefined && !Number.isInteger(rp_uid)) ||
		(raw.rp_source !== undefined && raw.rp_source !== '' && !Number.isInteger(rp_source)) ||
		(raw.rp_repairer !== undefined && raw.rp_repairer !== '' && !Number.isInteger(rp_repairer)) ||
		![rp_event, rp_section, rp_tryfix, rp_fixed].every((value) => Number.isInteger(value));

	if (hasInvalidNumber || !rp_item) {
		return null;
	}

	return {
		rp_uid,
		rp_event,
		rp_item,
		rp_problem,
		rp_section,
		rp_source,
		rp_repairer,
		rp_tryfix: rp_tryfix ? 1 : 0,
		rp_fixed: rp_fixed ? 1 : 0,
		rp_comments,
	};
};

const selectRepairById = async (repairId: number): Promise<RepairRow | null> => {
	const [rows] = await pool.query<RepairRow[]>(
		`
		SELECT
			r.repair_id,
			r.rp_uid,
			r.rp_event,
			r.rp_item,
			r.rp_problem,
			r.rp_section,
			r.rp_source,
			r.rp_repairer,
			r.rp_tryfix,
			r.rp_fixed,
			r.rp_comments,
			r.rp_image,
			e.ev_date AS event_date,
			e.ev_comment AS event_comment,
			e.ev_venue AS venue_id,
			venue.lk_name AS venue_name,
			section.lk_name AS section_name,
			source.lk_name AS source_name,
			repairer.lk_name AS repairer_name
		FROM repair r
		INNER JOIN event e
			ON e.event_id = r.rp_event
		LEFT JOIN lookup source
			ON source.lookup_id = r.rp_source
		 AND source.lk_group = 'source'
		LEFT JOIN lookup section
			ON section.lookup_id = r.rp_section
		 AND section.lk_group = 'section'
		LEFT JOIN lookup venue
			ON venue.lookup_id = e.ev_venue
		 AND venue.lk_group = 'venue'
		LEFT JOIN lookup repairer
			ON repairer.lookup_id = r.rp_repairer
		 AND repairer.lk_group = 'repairer'
		WHERE r.repair_id = ?
		LIMIT 1
		`,
		[repairId],
	);

	return rows[0] ?? null;
};

app.get('/api/events/summary', async (req, res, next) => {
	const toDate = typeof req.query.toDate === 'string' ? req.query.toDate : '';
	if (!isValidEventDate(toDate)) {
		res.status(400).json({ message: 'A valid toDate is required.' });
		return;
	}

	try {
		const [rows] = await pool.query<EventSummaryRow[]>(
			`
			SELECT recent.event_id, recent.ev_date, venue.lk_name AS venue_name,
				COUNT(r.repair_id) AS total_repairs,
				COUNT(CASE WHEN r.rp_fixed <> 0 THEN 1 END) AS fixed_repairs
			FROM (
				SELECT event_id, ev_date, ev_venue
				FROM event
				WHERE ev_date <= ?
				ORDER BY ev_date DESC, event_id DESC
			) recent
			LEFT JOIN lookup venue ON venue.lookup_id = recent.ev_venue AND venue.lk_group = 'venue'
			LEFT JOIN repair r ON r.rp_event = recent.event_id
			GROUP BY recent.event_id, recent.ev_date, venue.lk_name
			ORDER BY recent.ev_date DESC, recent.event_id DESC
			`,
			[toDate],
		);
		res.json(rows);
	} catch (error) {
		next(error);
	}
});

app.get('/api/events', async (req, res, next) => {
	const venueId = parseIntParam(req.query.venueId as string | undefined);
	const fromDate = (req.query.fromDate as string | undefined) ?? null;
	const toDate = (req.query.toDate as string | undefined) ?? null;

	if (req.query.venueId && venueId === undefined) {
		res.status(400).json({ message: 'venueId must be a number.' });
		return;
	}

	try {
		const [rows] = await pool.query<EventRow[]>(
			`
			SELECT e.event_id, e.ev_date, e.ev_venue, e.ev_comment, v.lk_name AS venue_name
			FROM event e
			LEFT JOIN lookup v
				ON v.lookup_id = e.ev_venue
			 AND v.lk_group = 'venue'
			WHERE (? IS NULL OR e.ev_venue = ?)
				AND (? IS NULL OR e.ev_date >= ?)
				AND (? IS NULL OR e.ev_date <= ?)
			ORDER BY e.ev_date DESC, e.event_id DESC
			`,
			[venueId ?? null, venueId ?? null, fromDate, fromDate, toDate, toDate],
		);

		res.json(rows);
	} catch (error) {
		next(error);
	}
});

const parseEventPayload = (body: { ev_date?: unknown; ev_venue?: unknown; ev_comment?: unknown }) => {
	const date = typeof body?.ev_date === 'string' ? body.ev_date : '';
	const venueId = body?.ev_venue;
	const comment = typeof body?.ev_comment === 'string' ? body.ev_comment.trim() : '';

	if (
		!isValidEventDate(date)
		|| typeof venueId !== 'number'
		|| !Number.isSafeInteger(venueId)
		|| venueId <= 0
		|| (body?.ev_comment !== undefined && typeof body.ev_comment !== 'string')
		|| Array.from(comment).length > 255
	) {
		return null;
	}
	return { date, venueId, comment };
};

const selectEventVenue = async (venueId: number) => {
	const [venues] = await pool.query<LookupRow[]>(
		"SELECT lookup_id, lk_name FROM lookup WHERE lookup_id = ? AND lk_group = 'venue' AND COALESCE(lk_header, 0) = 0 LIMIT 1",
		[venueId],
	);
	return venues[0];
};

app.post('/api/events', requireAuthenticated, async (req, res, next) => {
	const payload = parseEventPayload(req.body);
	if (!payload) {
		res.status(400).json({ message: 'A valid date, venue, and comment of at most 255 characters are required.' });
		return;
	}
	const { date, venueId, comment } = payload;

	try {
		const venue = await selectEventVenue(venueId);
		if (!venue) {
			res.status(400).json({ message: 'Please select a valid venue.' });
			return;
		}

		const [result] = await pool.execute<ResultSetHeader>(
			'INSERT INTO event (ev_date, ev_venue, ev_comment) VALUES (?, ?, ?)',
			[date, venueId, comment],
		);
		res.status(201).json({
			event_id: result.insertId,
			ev_date: date,
			ev_venue: venueId,
			ev_comment: comment,
			venue_name: venue.lk_name,
		});
	} catch (error) {
		next(error);
	}
});

app.put('/api/admin/events/:id', requireAdmin, async (req, res, next) => {
	const id = adminId(req.params.id);
	const payload = parseEventPayload(req.body);
	if (!id || !payload) {
		res.status(400).json({ message: 'A valid date, venue, and comment of at most 255 characters are required.' });
		return;
	}
	const { date, venueId, comment } = payload;
	try {
		const venue = await selectEventVenue(venueId);
		if (!venue) {
			res.status(400).json({ message: 'Please select a valid venue.' });
			return;
		}
		const [result] = await pool.execute<ResultSetHeader>(
			'UPDATE event SET ev_date = ?, ev_venue = ?, ev_comment = ? WHERE event_id = ?',
			[date, venueId, comment, id],
		);
		if (result.affectedRows === 0) {
			res.status(404).json({ message: 'Event not found.' });
			return;
		}
		res.json({ event_id: id, ev_date: date, ev_venue: venueId, ev_comment: comment, venue_name: venue.lk_name });
	} catch (error) {
		next(error);
	}
});

app.delete('/api/admin/events/:id', requireAdmin, async (req, res, next) => {
	const id = adminId(req.params.id);
	if (!id) {
		res.status(400).json({ message: 'Invalid event id.' });
		return;
	}
	try {
		const [result] = await pool.execute<ResultSetHeader>(
			'DELETE FROM event WHERE event_id = ? AND NOT EXISTS (SELECT 1 FROM repair WHERE repair.rp_event = event.event_id)',
			[id],
		);
		if (result.affectedRows === 0) {
			const [rows] = await pool.query<EventRow[]>('SELECT event_id FROM event WHERE event_id = ?', [id]);
			if (!rows[0]) res.status(404).json({ message: 'Event not found.' });
			else res.status(409).json({ message: 'This event has repairs and cannot be deleted.' });
			return;
		}
		res.status(204).send();
	} catch (error) {
		next(error);
	}
});

app.get('/api/repairs', async (req, res, next) => {
	const eventId = parseIntParam(req.query.eventId as string | undefined);
	const fixed = parseIntParam(req.query.fixed as string | undefined);
	const tryfix = parseIntParam(req.query.tryfix as string | undefined);
	const sourceId = parseIntParam(req.query.sourceId as string | undefined);
	const sectionId = parseIntParam(req.query.sectionId as string | undefined);
	const hasInvalidNumberParam =
		(req.query.eventId && eventId === undefined) ||
		(req.query.fixed && fixed === undefined) ||
		(req.query.tryfix && tryfix === undefined) ||
		(req.query.sourceId && sourceId === undefined) ||
		(req.query.sectionId && sectionId === undefined);

	if (hasInvalidNumberParam) {
		res.status(400).json({ message: 'One or more numeric query params are invalid.' });
		return;
	}

	try {
		const [rows] = await pool.query<RepairRow[]>(
			`
			SELECT
				r.repair_id,
				r.rp_uid,
				r.rp_event,
				r.rp_item,
				r.rp_problem,
				r.rp_section,
				r.rp_source,
				r.rp_repairer,
				r.rp_tryfix,
				r.rp_fixed,
				r.rp_comments,
				r.rp_image,
				e.ev_date AS event_date,
				e.ev_comment AS event_comment,
				e.ev_venue AS venue_id,
				venue.lk_name AS venue_name,
				section.lk_name AS section_name,
				source.lk_name AS source_name,
				repairer.lk_name AS repairer_name
			FROM repair r
			INNER JOIN event e
				ON e.event_id = r.rp_event
			LEFT JOIN lookup source
				ON source.lookup_id = r.rp_source
			 AND source.lk_group = 'source'
			LEFT JOIN lookup section
				ON section.lookup_id = r.rp_section
			 AND section.lk_group = 'section'
			LEFT JOIN lookup venue
				ON venue.lookup_id = e.ev_venue
			 AND venue.lk_group = 'venue'
			LEFT JOIN lookup repairer
				ON repairer.lookup_id = r.rp_repairer
			 AND repairer.lk_group = 'repairer'
			WHERE (? IS NULL OR r.rp_event = ?)
				AND (? IS NULL OR r.rp_fixed = ?)
				AND (? IS NULL OR r.rp_tryfix = ?)
				AND (? IS NULL OR r.rp_source = ?)
				AND (? IS NULL OR r.rp_section = ?)
			ORDER BY r.rp_uid DESC, r.repair_id DESC
			`,
			[
				eventId ?? null,
				eventId ?? null,
				fixed ?? null,
				fixed ?? null,
				tryfix ?? null,
				tryfix ?? null,
				sourceId ?? null,
				sourceId ?? null,
				sectionId ?? null,
				sectionId ?? null,
			],
		);

		res.json(rows);
	} catch (error) {
		next(error);
	}
});

app.get('/api/repairs/max-uid', async (_req, res, next) => {
	try {
		const [rows] = await pool.query<MaxUidRow[]>('SELECT MAX(rp_uid) AS max_uid FROM repair');
		res.json({ maxUid: rows[0]?.max_uid ?? 0 });
	} catch (error) {
		next(error);
	}
});

app.post('/api/import/repairs-csv', requireAdmin, async (_req, res, next) => {
	try {
		const csvContent = await fs.readFile(csvImportPath, 'utf8');
		const csvRows = parse(csvContent, {
			columns: true,
			skip_empty_lines: true,
			trim: true,
		}) as CsvRepairRow[];

		const [eventRows] = await pool.query<EventDateRow[]>('SELECT event_id, ev_date FROM event ORDER BY event_id DESC');
		const eventIdByDate = new Map<string, number>();
		for (const row of eventRows) {
			if (!eventIdByDate.has(row.ev_date)) {
				eventIdByDate.set(row.ev_date, row.event_id);
			}
		}

		const [uidRows] = await pool.query<RowDataPacket[]>('SELECT rp_uid FROM repair');
		const existingUids = new Set<number>(uidRows.map((row) => Number(row.rp_uid)).filter((value) => Number.isInteger(value)));

		const [lookupRows] = await pool.query<LookupRow[]>(
			`
			SELECT lookup_id, lk_group, lk_name, lk_seq, lk_header
			FROM lookup
			WHERE lk_group IN ('source', 'section')
				AND COALESCE(lk_header, 0) = 0
			`,
		);

		const sourceLookup = new Map<string, number>();
		const sectionLookup = new Map<string, number>();
		for (const row of lookupRows) {
			if (row.lk_group === 'source') {
				sourceLookup.set(row.lk_name.toLowerCase(), row.lookup_id);
			}
			if (row.lk_group === 'section') {
				sectionLookup.set(row.lk_name.toLowerCase(), row.lookup_id);
			}
		}

		const ensureLookupId = async (group: 'source' | 'section', rawName: string): Promise<number> => {
			const normalizedName = normalizeLookupName(rawName);
			if (!normalizedName) {
				return 0;
			}

			const key = normalizedName.toLowerCase();
			const map = group === 'source' ? sourceLookup : sectionLookup;
			const existingId = map.get(key);
			if (existingId !== undefined) {
				return existingId;
			}

			const [nextRows] = await pool.query<LookupCreateRow[]>(
				`
				SELECT
					COALESCE(MAX(lookup_id), 0) + 1 AS next_lookup_id,
					COALESCE(MAX(CASE WHEN lk_group = ? THEN lk_seq END), 0) + 1 AS next_seq
				FROM lookup
				`,
				[group],
			);

			const nextLookupId = nextRows[0]?.next_lookup_id ?? 1;
			const nextSeq = nextRows[0]?.next_seq ?? 1;

			await pool.execute(
				'INSERT INTO lookup (lookup_id, lk_group, lk_name, lk_seq, lk_header) VALUES (?, ?, ?, ?, 0)',
				[nextLookupId, group, normalizedName, nextSeq],
			);

			map.set(key, nextLookupId);
			return nextLookupId;
		};

		let inserted = 0;
		let skippedExisting = 0;
		let skippedInvalid = 0;
		let createdSourceLookups = 0;
		let createdSectionLookups = 0;
		const errors: string[] = [];

		for (const row of csvRows) {
			const uid = Number.parseInt(String(row.rp_uid ?? '').trim(), 10);
			if (!Number.isInteger(uid)) {
				skippedInvalid += 1;
				errors.push(`Invalid rp_uid: ${row.rp_uid}`);
				continue;
			}

			if (existingUids.has(uid)) {
				skippedExisting += 1;
				continue;
			}

			const eventDate = parseCsvDate(String(row.rp_event ?? ''));
			const eventId = eventDate ? eventIdByDate.get(eventDate) : undefined;

			if (!eventId) {
				skippedInvalid += 1;
				errors.push(`No matching event for date: ${row.rp_event}`);
				continue;
			}

			const rpItem = String(row.rp_item ?? '').trim();
			if (!rpItem) {
				skippedInvalid += 1;
				errors.push(`Missing rp_item for rp_uid: ${uid}`);
				continue;
			}

			const sourceName = String(row.rp_source ?? '');
			const sectionName = String(row.rp_section ?? '');
			const sourceKey = normalizeLookupName(sourceName).toLowerCase();
			const sectionKey = normalizeLookupName(sectionName).toLowerCase();

			const hadSourceLookup = sourceKey ? sourceLookup.has(sourceKey) : true;
			const hadSectionLookup = sectionKey ? sectionLookup.has(sectionKey) : true;

			const sourceId = await ensureLookupId('source', sourceName);
			const sectionId = await ensureLookupId('section', sectionName);

			if (!hadSourceLookup && sourceKey) {
				createdSourceLookups += 1;
			}
			if (!hadSectionLookup && sectionKey) {
				createdSectionLookups += 1;
			}

			await pool.execute(
				`
				INSERT INTO repair
					(rp_uid, rp_event, rp_item, rp_problem, rp_section, rp_source, rp_repairer, rp_tryfix, rp_fixed, rp_comments)
				VALUES
					(?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
				`,
				[
					uid,
					eventId,
					rpItem,
					String(row.rp_problem ?? '').trim(),
					sectionId,
					sourceId,
					parseCsvBoolean(String(row.rp_tryfix ?? '')),
					parseCsvBoolean(String(row.rp_fixed ?? '')),
					String(row.rp_comment ?? '').trim(),
				],
			);

			existingUids.add(uid);
			inserted += 1;
		}

		res.json({
			file: csvImportPath,
			totalRows: csvRows.length,
			inserted,
			skippedExisting,
			skippedInvalid,
			createdLookups: {
				source: createdSourceLookups,
				section: createdSectionLookups,
			},
			errors: errors.slice(0, 25),
		});
	} catch (error) {
		next(error);
	}
});

app.get('/api/repairs/:id', async (req, res, next) => {
	const id = parseIntParam(typeof req.params.id === 'string' ? req.params.id : undefined);

	if (id === undefined) {
		res.status(400).json({ message: 'Repair id must be a number.' });
		return;
	}

	try {
		const row = await selectRepairById(id);

		if (!row) {
			res.status(404).json({ message: 'Repair not found.' });
			return;
		}

		res.json(row);
	} catch (error) {
		next(error);
	}
});

const imageContentTypes: Record<string, string> = {
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	png: 'image/png',
	webp: 'image/webp',
};

const imagePath = (filename: string): string => {
	if (!/^[a-z0-9][a-z0-9-]*\.(?:jpg|jpeg|png|webp)$/.test(filename)) {
		throw new Error('Invalid stored repair image filename.');
	}
	return path.join(imageDirectory, filename);
};

const imageExtension = (data: Buffer): string | null => {
	if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'jpg';
	if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
	if (data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'webp';
	return null;
};

const isAnimatedPng = (data: Buffer): boolean => {
	let offset = 8;
	while (offset + 12 <= data.length) {
		const length = data.readUInt32BE(offset);
		if (length > data.length - offset - 12) break;
		const type = data.toString('ascii', offset + 4, offset + 8);
		if (type === 'acTL') return true;
		if (type === 'IDAT' || type === 'IEND') break;
		offset += length + 12;
	}
	return false;
};

const findRepairImage = async (id: number): Promise<RepairImageRow | undefined> => {
	const [rows] = await pool.query<RepairImageRow[]>('SELECT repair_id, rp_image FROM repair WHERE repair_id = ? LIMIT 1', [id]);
	return rows[0];
};

const cleanupRepairImage = async (filename: string | null): Promise<string | undefined> => {
	if (!filename?.trim()) return undefined;
	try {
		const filepath = imagePath(filename);
		const [references] = await pool.query<RepairImageRow[]>('SELECT repair_id FROM repair WHERE rp_image = ? LIMIT 1', [filename]);
		if (references.length === 0) await fs.unlink(filepath);
		return undefined;
	} catch (error) {
		console.error('Unable to remove previous repair image:', error);
		return 'The record was updated, but the previous image file could not be removed. Contact an administrator.';
	}
};

const imageBody = express.raw({ type: () => true, limit: imageSizeLimit });
const readImageBody: express.RequestHandler = (req, res, next) => {
	imageBody(req, res, (error?: unknown) => {
		if (error && typeof error === 'object' && 'type' in error && error.type === 'entity.too.large') {
			res.status(413).json({ message: 'Images must be at most 5 MB.' });
		} else {
			next(error);
		}
	});
};

app.get('/api/repairs/:id/image', async (req, res, next) => {
	const id = adminId(req.params.id);
	if (!id) {
		res.status(400).json({ message: 'Invalid repair id.' });
		return;
	}
	try {
		const repair = await findRepairImage(id);
		if (!repair || !repair.rp_image?.trim()) {
			res.status(404).json({ message: 'Image not found.' });
			return;
		}
		const filename = repair.rp_image;
		const file = await fs.readFile(imagePath(filename));
		const extension = path.extname(filename).slice(1);
		const contentType = imageContentTypes[extension];
		if (!contentType) throw new Error('Invalid stored repair image type.');
		res.set('X-Content-Type-Options', 'nosniff');
		res.set('Cache-Control', 'no-cache');
		res.type(contentType).send(file);
	} catch (error) {
		if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
			res.status(404).json({ message: 'Image file not found.' });
			return;
		}
		next(error);
	}
});

app.put('/api/repairs/:id/image', requireAuthenticated, readImageBody, async (req, res, next) => {
	const id = adminId(req.params.id);
	if (!id) {
		res.status(400).json({ message: 'Invalid repair id.' });
		return;
	}
	const extension = Buffer.isBuffer(req.body) ? imageExtension(req.body) : null;
	const contentType = req.get('content-type')?.split(';')[0]?.trim().toLowerCase();
	if (!extension || contentType !== imageContentTypes[extension]) {
		res.status(415).json({ message: 'Choose a JPEG, PNG or WebP image.' });
		return;
	}
	let originalName: string;
	try {
		originalName = decodeURIComponent(req.get('x-file-name') ?? '');
	} catch {
		res.status(400).json({ message: 'Invalid image filename.' });
		return;
	}
	if (!originalName) {
		res.status(400).json({ message: 'An image filename is required.' });
		return;
	}
	const basename = (originalName.split(/[\\/]/).pop() ?? '').replace(/\.[^.]*$/, '');
	const cleaned = basename.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 200).replace(/-+$/g, '');
	const filename = `${cleaned || 'image'}-${randomBytes(12).toString('hex')}.${extension}`;
	const filepath = imagePath(filename);
	try {
		const repair = await findRepairImage(id);
		if (!repair) {
			res.status(404).json({ message: 'Repair not found.' });
			return;
		}
		if (extension === 'png' && isAnimatedPng(req.body)) {
			res.status(415).json({ message: 'Animated images are not supported. Choose a static image.' });
			return;
		}
		let image: Buffer;
		try {
			const processor = sharp(req.body, { animated: true });
			const metadata = await processor.metadata();
			if ((metadata.pages ?? 1) > 1) {
				res.status(415).json({ message: 'Animated images are not supported. Choose a static image.' });
				return;
			}
			if (!metadata.width || !metadata.height) {
				res.status(422).json({ message: 'Unable to determine image dimensions.' });
				return;
			}
			const rotated = metadata.orientation !== undefined && metadata.orientation >= 5 && metadata.orientation <= 8;
			const width = rotated ? metadata.height : metadata.width;
			const height = rotated ? metadata.width : metadata.height;
			const maxWidth = height > width ? 1200 : 1600;
			const maxHeight = height > width ? 1600 : 1200;
			image = width <= maxWidth && height <= maxHeight
				? req.body
				: await processor.rotate().resize(maxWidth, maxHeight, { fit: 'inside', withoutEnlargement: true }).toBuffer();
		} catch (error) {
			console.error('Unable to process repair image:', error);
			res.status(422).json({ message: 'Unable to process the image. Choose a valid JPEG, PNG or WebP image.' });
			return;
		}
		await fs.mkdir(imageDirectory, { recursive: true });
		await fs.writeFile(filepath, image, { flag: 'wx' });
		let result: ResultSetHeader;
		try {
			[result] = await pool.execute<ResultSetHeader>(
				'UPDATE repair SET rp_image = ? WHERE repair_id = ? AND rp_image <=> ?',
				[filename, id, repair.rp_image],
			);
		} catch (error) {
			console.error('Image update failed; the new file was retained because the database update may have completed:', filepath);
			throw error;
		}
		if (result.affectedRows === 0) {
			try {
				await fs.unlink(filepath);
			} catch (error) {
				console.error('Unable to remove an unused upload:', error);
				res.status(409).json({ message: 'The repair changed during upload, and the unused image could not be removed. Contact an administrator.' });
				return;
			}
			res.status(409).json({ message: 'The repair changed during upload. Refresh and try again.' });
			return;
		}
		const warning = await cleanupRepairImage(repair.rp_image);
		res.json({ rp_image: filename, ...(warning ? { warning } : {}) });
	} catch (error) {
		next(error);
	}
});

app.delete('/api/repairs/:id/image', requireAuthenticated, async (req, res, next) => {
	const id = adminId(req.params.id);
	if (!id) {
		res.status(400).json({ message: 'Invalid repair id.' });
		return;
	}
	try {
		const repair = await findRepairImage(id);
		if (!repair) {
			res.status(404).json({ message: 'Repair not found.' });
			return;
		}
		const [result] = await pool.execute<ResultSetHeader>(
			'UPDATE repair SET rp_image = NULL WHERE repair_id = ? AND rp_image <=> ?',
			[id, repair.rp_image],
		);
		if (result.affectedRows === 0) {
			res.status(409).json({ message: 'The repair changed while removing the image. Refresh and try again.' });
			return;
		}
		const warning = await cleanupRepairImage(repair.rp_image);
		res.json({ rp_image: null, ...(warning ? { warning } : {}) });
	} catch (error) {
		next(error);
	}
});

app.post('/api/repairs', requireAuthenticated, async (req, res, next) => {
	const payload = parseRepairPayload(req.body);

	if (!payload) {
		res.status(400).json({ message: 'Invalid repair payload.' });
		return;
	}

	try {
		const [maxUidRows] = await pool.query<MaxUidRow[]>('SELECT MAX(rp_uid) AS max_uid FROM repair');
		const nextRpUid = (maxUidRows[0]?.max_uid ?? 0) + 1;

		const [result] = await pool.execute<ResultSetHeader>(
			`
			INSERT INTO repair
				(rp_uid, rp_event, rp_item, rp_problem, rp_section, rp_source, rp_repairer, rp_tryfix, rp_fixed, rp_comments)
			VALUES
				(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`,
			[
				nextRpUid,
				payload.rp_event,
				payload.rp_item,
				payload.rp_problem,
				payload.rp_section,
				payload.rp_source,
				payload.rp_repairer,
				payload.rp_tryfix,
				payload.rp_fixed,
				payload.rp_comments,
			],
		);

		const row = await selectRepairById(result.insertId);
		res.status(201).json(row);
	} catch (error) {
		next(error);
	}
});

app.put('/api/repairs/:id', requireAdmin, async (req, res, next) => {
	const id = parseIntParam(typeof req.params.id === 'string' ? req.params.id : undefined);
	const payload = parseRepairPayload(req.body);

	if (id === undefined || !payload) {
		res.status(400).json({ message: 'Invalid request.' });
		return;
	}

	try {
		const [result] = await pool.execute<ResultSetHeader>(
			`
			UPDATE repair
			SET
				rp_uid = ?,
				rp_event = ?,
				rp_item = ?,
				rp_problem = ?,
				rp_section = ?,
				rp_source = ?,
				rp_repairer = ?,
				rp_tryfix = ?,
				rp_fixed = ?,
				rp_comments = ?
			WHERE repair_id = ?
			`,
			[
				payload.rp_uid,
				payload.rp_event,
				payload.rp_item,
				payload.rp_problem,
				payload.rp_section,
				payload.rp_source,
				payload.rp_repairer,
				payload.rp_tryfix,
				payload.rp_fixed,
				payload.rp_comments,
				id,
			],
		);

		if (result.affectedRows === 0) {
			res.status(404).json({ message: 'Repair not found.' });
			return;
		}

		const row = await selectRepairById(id);
		res.json(row);
	} catch (error) {
		next(error);
	}
});

app.delete('/api/repairs/:id', requireAdmin, async (req, res, next) => {
	const id = parseIntParam(typeof req.params.id === 'string' ? req.params.id : undefined);

	if (id === undefined) {
		res.status(400).json({ message: 'Repair id must be a number.' });
		return;
	}

	try {
		const repair = await findRepairImage(id);
		if (!repair) {
			res.status(404).json({ message: 'Repair not found.' });
			return;
		}
		const [result] = await pool.execute<ResultSetHeader>(
			'DELETE FROM repair WHERE repair_id = ? AND rp_image <=> ? LIMIT 1',
			[id, repair.rp_image],
		);

		if (result.affectedRows === 0) {
			res.status(409).json({ message: 'The repair changed while deleting it. Refresh and try again.' });
			return;
		}
		const warning = await cleanupRepairImage(repair.rp_image);
		if (warning) res.json({ warning });
		else res.status(204).send();
	} catch (error) {
		next(error);
	}
});

app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
	console.error(error);
	res.status(500).json({ message: 'Internal server error' });
});

app.listen(port, () => {
	console.log(`API listening on port ${port}`);
});
