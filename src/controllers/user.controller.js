import { userService } from '../services/user.service.js';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { env } from '../config/env.js';
import { User } from '../models/user.model.js';
import { LoginRequest } from '../models/loginRequest.model.js';
import { LoginLog } from '../models/loginLog.model.js';
import { AuditLog } from '../models/auditLog.model.js';
import { realtimeService } from '../services/socket.service.js';
import { Vendor } from '../models/vendor.model.js';
import { GuestUser } from '../models/guestUser.model.js';
import { parseUserAgent } from '../utils/deviceInfo.js';
import { AUTH_COOKIE_NAME, clearAuthCookie, parseCookies, resolveSafeUploadPath, setAuthCookie } from '../utils/security.util.js';
import { hasUsersViewPermission, hasCreateUserPermission } from '../middleware/auth.middleware.js';
import mongoose from 'mongoose';
import otpService from '../services/otp.service.js';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Ensure user uploads directory exists
const userUploadsDir = path.join(__dirname, '../../uploads/user-documents');
if (!fs.existsSync(userUploadsDir)) {
    fs.mkdirSync(userUploadsDir, { recursive: true });
}

// Multer Storage Configuration for User/Subuser Documents
const userDocStorage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, userUploadsDir);
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname);
        const nameWithoutExt = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9]/g, '_');
        cb(null, `${nameWithoutExt}_${uniqueSuffix}${ext}`);
    }
});

export const userDocUpload = multer({
    storage: userDocStorage,
    limits: { fileSize: 25 * 1024 * 1024 }, // 25MB max
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname || '').toLowerCase();
        const mime = (file.mimetype || '').toLowerCase();

        // Explicitly block active web/executable content (SVG XSS, HTML, JS)
        if (/^\.(svg|html|htm|xhtml|xml|js|mjs|cjs|php|exe|bat|cmd|sh|ps1)$/i.test(ext) || mime.includes('svg') || mime.includes('html')) {
            return cb(new Error('Invalid or unsafe file format.'));
        }

        const allowedExt = /^\.(jpeg|jpg|png|gif|webp|pdf|doc|docx|xls|xlsx|csv|zip)$/i.test(ext);
        const allowedMime = /^(image\/(jpeg|jpg|png|gif|webp)|application\/(pdf|msword|vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet)|vnd\.ms-excel|zip|x-zip-compressed)|text\/csv)$/i.test(mime);
        if (allowedExt && allowedMime) {
            return cb(null, true);
        }
        cb(new Error('Invalid file format. Allowed formats: PDF, Images (JPG/PNG/GIF/WEBP), Word, Excel, CSV, ZIP'));
    }
});

/**
 * [SHARED] & [WEB] User Controller
 * Handles authentication, approvals, subusers, RBAC, and real-time SSE.
 * - [SHARED]: Core login, guest access, login approval polling, profile, user/subuser CRUD.
 * - [WEB]: logoutUser, getOnlineUsers, streamRealtimeEvents.
 */

/**
 * [SHARED] generateUserToken - Issue signed JWT containing user ID, role, and store assignments
 */
const generateUserToken = (user) => {
    return jwt.sign(
        { 
            id: user._id, 
            email: user.email || user.contactEmail, 
            role: user.role || 'User', 
            name: user.name,
            isVendor: user.isVendor || false,
            projects: user.projects,
            stores: user.stores,
            tv: user.tokenVersion ?? 0
        },
        env.JWT_SECRET,
        { expiresIn: '30d' }
    );
};

/**
 * [SHARED] createUser - Create a new system user with credentials and permissions (Admin only)
 */
const createUser = async (req, res, next) => {
    try {
        const cleanEmail = (req.body.email || '').trim().toLowerCase();
        const strictEmailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+$/i;
        if (!cleanEmail || !strictEmailRegex.test(cleanEmail)) {
            return res.status(400).json({
                success: false,
                message: "Email address must contain '@' and '.' (e.g. name@domain.com)."
            });
        }
        const existingEmail = await userService.getUserByEmail(cleanEmail);
        if (existingEmail) {
            return res.status(400).json({ success: false, message: 'Email already registered' });
        }

        if (!req.body.user_id || !String(req.body.user_id).trim()) {
            let generatedId = 'EMP-' + Math.floor(10000 + Math.random() * 90000);
            while (await User.findOne({ user_id: generatedId })) {
                generatedId = 'EMP-' + Math.floor(10000 + Math.random() * 90000);
            }
            req.body.user_id = generatedId;
        }
        if (!req.body.name || !String(req.body.name).trim()) {
            req.body.name = cleanEmail.split('@')[0] || 'User';
        }
        const user = await userService.createUser(req.body);
        const userObj = user.toObject();
        delete userObj.password;

        res.status(201).json({ success: true, data: userObj });
    } catch (error) {
        next(error);
    }
};

const getUsers = async (req, res, next) => {
    try {
        const users = await userService.getUsers(req.user, req.query);
        res.status(200).json({ success: true, data: users });
    } catch (error) {
        next(error);
    }
};

const getUserById = async (req, res, next) => {
    try {
        const user = await userService.getUserById(req.params.id, req.user);
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }
        res.status(200).json({ success: true, data: user });
    } catch (error) {
        if (error.message && error.message.includes('Access denied')) {
            return res.status(403).json({ success: false, message: error.message });
        }
        next(error);
    }
};

const updateUser = async (req, res, next) => {
    try {
        const user = await userService.updateUser(req.params.id, req.body, req.user);
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }
        await AuditLog.create({
            actor: req.user._id,
            action: 'UPDATE_USER',
            targetUser: user._id,
            details: { name: user.name, role: user.role }
        });
        res.status(200).json({ success: true, data: user });
    } catch (error) {
        if (error.message && error.message.includes('Access denied')) {
            return res.status(403).json({ success: false, message: error.message });
        }
        next(error);
    }
};

const deleteUser = async (req, res, next) => {
    try {
        const user = await userService.deleteUser(req.params.id, req.user);
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }
        await AuditLog.create({
            actor: req.user._id,
            action: 'DELETE_USER',
            targetUser: req.params.id,
            details: { name: user.name }
        });
        res.status(200).json({ success: true, data: {} });
    } catch (error) {
        if (error.message && error.message.includes('Access denied')) {
            return res.status(403).json({ success: false, message: error.message });
        }
        next(error);
    }
};

// Subuser Endpoints
const getSubusers = async (req, res, next) => {
    try {
        if (!hasUsersViewPermission(req.user)) {
            return res.status(403).json({ success: false, message: 'Access denied. You do not have permission to view subusers.' });
        }
        const subusers = await userService.getSubusers(req.user);
        res.status(200).json({ success: true, data: subusers });
    } catch (error) {
        next(error);
    }
};

const createSubuser = async (req, res, next) => {
    try {
        if (!hasCreateUserPermission(req.user)) {
            return res.status(403).json({ success: false, message: 'Access denied. You do not have permission to create subusers.' });
        }
        const cleanEmail = (req.body.email || '').trim().toLowerCase();
        const strictEmailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+$/i;
        if (!cleanEmail || !strictEmailRegex.test(cleanEmail)) {
            return res.status(400).json({
                success: false,
                message: "Email address must contain '@' and '.' (e.g. name@domain.com)."
            });
        }
        const existingEmail = await userService.getUserByEmail(cleanEmail);
        if (existingEmail) {
            return res.status(400).json({ success: false, message: 'Email already registered' });
        }

        const subuser = await userService.createSubuser(req.body, req.user);
        await AuditLog.create({
            actor: req.user._id,
            action: 'CREATE_SUBUSER',
            targetUser: subuser._id,
            details: { name: subuser.name, email: subuser.email, parentUser: subuser.parentUser }
        });

        res.status(201).json({ success: true, data: subuser });
    } catch (error) {
        if (error.message && error.message.includes('Access denied')) {
            return res.status(403).json({ success: false, message: error.message });
        }
        next(error);
    }
};

const updateSubuser = async (req, res, next) => {
    try {
        if (!hasCreateUserPermission(req.user)) {
            return res.status(403).json({ success: false, message: 'Access denied. You do not have permission to edit subusers.' });
        }
        const subuser = await userService.updateUser(req.params.id, req.body, req.user);
        if (!subuser) {
            return res.status(404).json({ success: false, message: 'Subuser not found' });
        }
        await AuditLog.create({
            actor: req.user._id,
            action: 'UPDATE_SUBUSER_PERMISSIONS',
            targetUser: subuser._id,
            details: { allowedPages: subuser.allowedPages, hasInspectionAccess: subuser.hasInspectionAccess }
        });
        res.status(200).json({ success: true, data: subuser });
    } catch (error) {
        if (error.message && error.message.includes('Access denied')) {
            return res.status(403).json({ success: false, message: error.message });
        }
        next(error);
    }
};

const deleteSubuser = async (req, res, next) => {
    try {
        if (!hasCreateUserPermission(req.user)) {
            return res.status(403).json({ success: false, message: 'Access denied. You do not have permission to delete subusers.' });
        }
        const user = await userService.deleteUser(req.params.id, req.user);
        if (!user) {
            return res.status(404).json({ success: false, message: 'Subuser not found' });
        }
        await AuditLog.create({
            actor: req.user._id,
            action: 'DELETE_SUBUSER',
            targetUser: req.params.id,
            details: { name: user.name, email: user.email }
        });
        res.status(200).json({ success: true, data: {} });
    } catch (error) {
        if (error.message && error.message.includes('Access denied')) {
            return res.status(403).json({ success: false, message: error.message });
        }
        next(error);
    }
};

const getCurrentUser = async (req, res, next) => {
    try {
        const authHeader = req.headers.authorization;
        if (authHeader && authHeader.startsWith('Bearer ')) {
            const cookies = parseCookies(req.headers.cookie || '');
            if (!cookies[AUTH_COOKIE_NAME]) {
                setAuthCookie(res, authHeader.split(' ')[1]);
            }
        }

        if (req.user && req.user.role === 'Guest') {
            return res.status(200).json({
                success: true,
                data: {
                    _id: req.user._id || 'guest_user_id',
                    id: req.user.id || 'guest_user_id',
                    name: req.user.name || 'Guest User',
                    email: req.user.email || 'guest@lnt.com',
                    role: 'Guest',
                    user_id: 'GUEST-001',
                    allowedPages: ['/qr-scanner'],
                    projects: [],
                    stores: []
                }
            });
        }

        if (req.user && (req.user.isVendor || req.user.role === 'Vendor')) {
            const vendor = await Vendor.findById(req.user._id)
                .populate('projects', 'name code location')
                .populate('stores', 'name code siteName')
                .select('-password');
            if (vendor) {
                return res.status(200).json({
                    success: true,
                    data: {
                        _id: vendor._id,
                        id: vendor._id.toString(),
                        name: vendor.name,
                        email: vendor.contactEmail,
                        phonenumber: vendor.contactPhone,
                        role: 'Vendor',
                        isVendor: true,
                        vendorCode: vendor.vendorCode,
                        contactPerson: vendor.contactPerson,
                        gstNumber: vendor.gstNumber,
                        allowedPages: vendor.allowedPages && vendor.allowedPages.length > 0
                            ? (vendor.allowedPages.includes('/qr-scanner') ? vendor.allowedPages : ['/qr-scanner', ...vendor.allowedPages])
                            : ['/qr-scanner', '/projects', '/stores', '/tools'],
                        projects: vendor.projects || [],
                        stores: vendor.stores || []
                    }
                });
            }
        }
        const user = await userService.getUserById(req.user._id);
        if (!user) {
            return res.status(404).json({ success: false, message: 'User session expired' });
        }
        res.status(200).json({ success: true, data: user });
    } catch (error) {
        next(error);
    }
};

// [SHARED] Request OTP for Email-based authentication
const requestOtp = async (req, res, next) => {
    try {
        const clientIp = req.ip || req.socket.remoteAddress || '';
        const userAgentHeader = req.headers['user-agent'] || '';
        const result = await otpService.requestOtp(req.body.email, { ip: clientIp, userAgent: userAgentHeader });
        return res.status(200).json(result);
    } catch (error) {
        const statusCode = error.status || 500;
        return res.status(statusCode).json({
            success: false,
            message: error.message,
            retryAfter: error.retryAfter
        });
    }
};

// [SHARED] Verify 6-digit OTP and issue JWT session
const verifyOtp = async (req, res, next) => {
    try {
        const clientIp = req.ip || req.socket.remoteAddress || '';
        const userAgentHeader = req.headers['user-agent'] || '';
        const result = await otpService.verifyOtp(req.body.email, req.body.otp, { ip: clientIp, userAgent: userAgentHeader });
        if (result?.token) {
            setAuthCookie(res, result.token);
        }
        return res.status(200).json(result);
    } catch (error) {
        const statusCode = error.status || 400;
        return res.status(statusCode).json({
            success: false,
            message: error.message
        });
    }
};

// User, Subuser & Vendor Login Flow (Supports Email OTP & Backward Compatibility)
const loginUser = async (req, res, next) => {
    try {
        const { email, password, otp } = req.body;
        const normalizedEmail = (email || '').trim().toLowerCase();
        const clientIp = req.ip || req.socket.remoteAddress || '';
        const userAgentHeader = req.headers['user-agent'] || '';
        const deviceInfo = parseUserAgent(userAgentHeader);

        // If OTP provided, verify OTP directly
        if (otp) {
            const result = await otpService.verifyOtp(normalizedEmail, otp, { ip: clientIp, userAgent: userAgentHeader });
            if (result?.token) {
                setAuthCookie(res, result.token);
            }
            return res.status(200).json(result);
        }

        // If no password provided, trigger OTP request
        if (!password) {
            const result = await otpService.requestOtp(normalizedEmail, { ip: clientIp, userAgent: userAgentHeader });
            return res.status(200).json(result);
        }

        // 1. First check User collection for internal team members and subusers
        const user = await userService.getUserByEmail(normalizedEmail);
        if (!user) {
            // 2. Fallback check Vendor collection for Vendor logins
            const vendor = await Vendor.findOne({
                $or: [
                    { contactEmail: normalizedEmail },
                    { email: normalizedEmail }
                ]
            });

            if (vendor) {
                if (vendor.status === 'Inactive') {
                    await LoginLog.create({
                        user: vendor._id,
                        userName: vendor.name,
                        userEmail: vendor.contactEmail,
                        role: 'Vendor',
                        status: 'Failed',
                        rejectionReason: 'Vendor account inactive',
                        ipAddress: clientIp,
                        userAgent: userAgentHeader,
                        deviceInfo
                    });
                    return res.status(403).json({ success: false, message: 'Vendor account is inactive. Please contact administrator.' });
                }
                const isVendorMatch = await vendor.comparePassword(password);
                if (!isVendorMatch) {
                    await LoginLog.create({
                        user: vendor._id,
                        userName: vendor.name,
                        userEmail: vendor.contactEmail,
                        role: 'Vendor',
                        status: 'Failed',
                        rejectionReason: 'Invalid password',
                        ipAddress: clientIp,
                        userAgent: userAgentHeader,
                        deviceInfo
                    });
                    return res.status(401).json({ success: false, message: 'Invalid email or password' });
                }

                const token = generateUserToken({
                    _id: vendor._id,
                    email: vendor.contactEmail,
                    role: 'Vendor',
                    name: vendor.name,
                    isVendor: true,
                    tokenVersion: vendor.tokenVersion ?? 0
                });

                setAuthCookie(res, token);

                const vendorObj = {
                    _id: vendor._id,
                    name: vendor.name,
                    email: vendor.contactEmail,
                    role: 'Vendor',
                    isVendor: true,
                    vendorCode: vendor.vendorCode,
                    contactPerson: vendor.contactPerson,
                    allowedPages: ['/projects', '/stores', '/tools']
                };

                await LoginLog.create({
                    user: vendor._id,
                    userName: vendor.name,
                    userEmail: vendor.contactEmail,
                    role: 'Vendor',
                    status: 'Success',
                    ipAddress: clientIp,
                    userAgent: userAgentHeader,
                    deviceInfo
                });

                return res.status(200).json({
                    success: true,
                    token,
                    user: vendorObj
                });
            }

            // Unknown account attempt
            await LoginLog.create({
                userName: normalizedEmail,
                userEmail: normalizedEmail,
                role: 'Unknown',
                status: 'Failed',
                rejectionReason: 'User not found',
                ipAddress: clientIp,
                userAgent: userAgentHeader,
                deviceInfo
            });

            return res.status(401).json({ success: false, message: 'Invalid email or password' });
        }

        const isMatch = await user.comparePassword(password);
        if (!isMatch) {
            await LoginLog.create({
                user: user._id,
                userName: user.name,
                userEmail: user.email,
                role: user.role || 'User',
                parentUser: user.parentUser || null,
                status: 'Failed',
                rejectionReason: 'Invalid password',
                ipAddress: clientIp,
                userAgent: userAgentHeader,
                deviceInfo
            });
            return res.status(401).json({ success: false, message: 'Invalid email or password' });
        }

        if (user.status === 'Inactive' || user.status === 'Suspended') {
            await LoginLog.create({
                user: user._id,
                userName: user.name,
                userEmail: user.email,
                role: user.role || 'User',
                parentUser: user.parentUser || null,
                status: 'Failed',
                rejectionReason: `Account ${user.status}`,
                ipAddress: clientIp,
                userAgent: userAgentHeader,
                deviceInfo
            });
            return res.status(403).json({
                success: false,
                message: `Your account is ${user.status.toLowerCase()}. Please contact your administrator.`
            });
        }

        // If Admin, log in directly
        if (user.role === 'Admin') {
            const token = generateUserToken(user);
            setAuthCookie(res, token);
            const userObj = user.toObject();
            delete userObj.password;

            await LoginLog.create({
                user: user._id,
                userName: user.name,
                userEmail: user.email,
                role: 'Admin',
                status: 'Success',
                ipAddress: clientIp,
                userAgent: userAgentHeader,
                deviceInfo
            });

            return res.status(200).json({
                success: true,
                token,
                user: userObj
            });
        }

        // Check if active PENDING request exists within last 10 minutes
        const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
        const existingPending = await LoginRequest.findOne({
            user: user._id,
            status: 'PENDING',
            requestedAt: { $gte: tenMinutesAgo }
        });

        if (existingPending) {
            return res.status(409).json({
                success: false,
                message: user.role === 'Subuser'
                    ? 'Login request sent. Waiting for parent user approval.'
                    : 'Login request sent. Waiting for administrator approval.',
                requestId: String(existingPending._id),
                data: {
                    requestId: String(existingPending._id),
                    pollSecret: existingPending.pollSecret,
                    userId: user._id,
                    email: user.email,
                    status: 'PENDING'
                }
            });
        }

        // Parent User Resolution for Subuser
        let parentUserName = null;
        if (user.role === 'Subuser' && user.parentUser) {
            const parent = await User.findById(user.parentUser);
            parentUserName = parent?.name || null;
        }

        // Create new PENDING LoginRequest
        const loginReq = await LoginRequest.create({
            user: user._id,
            userName: user.name,
            userEmail: user.email,
            parentUser: user.parentUser || null,
            status: 'PENDING',
            ipAddress: clientIp,
            userAgent: userAgentHeader
        });

        // Record in LoginLog
        await LoginLog.create({
            user: user._id,
            userName: user.name,
            userEmail: user.email,
            role: user.role || 'User',
            parentUser: user.parentUser || null,
            parentUserName,
            status: 'Pending Approval',
            ipAddress: clientIp,
            userAgent: userAgentHeader,
            deviceInfo,
            requestId: String(loginReq._id)
        });

        const requestPayload = {
            id: String(loginReq._id),
            user_id: user._id,
            user_name: user.name,
            user_email: user.email,
            role: user.role || 'User',
            parent_id: user.parentUser ? String(user.parentUser) : null,
            parent_name: parentUserName,
            status: 'PENDING',
            requested_at: loginReq.requestedAt
        };

        // Notify Parent User if Subuser; also notify Admins
        if (user.role === 'Subuser' && user.parentUser) {
            realtimeService.notifyUser(String(user.parentUser), 'new_login_request', requestPayload);
        }
        realtimeService.notifyAdmins('new_login_request', requestPayload);

        res.status(202).json({
            success: true,
            message: user.role === 'Subuser'
                ? 'Login request sent. Waiting for parent user approval.'
                : 'Login request sent. Waiting for administrator approval.',
            requestId: String(loginReq._id),
            data: {
                requestId: String(loginReq._id),
                pollSecret: loginReq.pollSecret,
                userId: user._id,
                email: user.email,
                status: 'PENDING'
            }
        });
    } catch (error) {
        next(error);
    }
};

// Check Login Request Status (Requires matching pollSecret; APPROVED token is single-use)
const checkLoginRequestStatus = async (req, res, next) => {
    try {
        const { requestId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(requestId)) {
            return res.status(400).json({ success: false, message: 'Invalid login request ID' });
        }
        const providedSecret = String(req.headers['x-poll-secret'] || req.query.secret || '').trim();
        const loginReq = await LoginRequest.findById(requestId).populate('user');

        if (!loginReq) {
            return res.status(404).json({ success: false, message: 'Login request not found' });
        }

        const expectedSecret = String(loginReq.pollSecret || '');
        const secretValid =
            expectedSecret.length > 0 &&
            providedSecret.length === expectedSecret.length &&
            crypto.timingSafeEqual(Buffer.from(providedSecret), Buffer.from(expectedSecret));

        if (!secretValid) {
            return res.status(403).json({ success: false, message: 'Invalid or missing login request secret' });
        }

        const tenMinutesMs = 10 * 60 * 1000;
        const isExpiredWindow = loginReq.requestedAt && (Date.now() - new Date(loginReq.requestedAt).getTime() > tenMinutesMs);
        if (loginReq.status === 'PENDING' && isExpiredWindow) {
            await LoginRequest.updateOne({ _id: loginReq._id, status: 'PENDING' }, { $set: { status: 'EXPIRED' } });
            return res.status(200).json({ success: true, status: 'EXPIRED', reason: 'Login request expired.' });
        }

        if (loginReq.status === 'CONSUMED') {
            return res.status(410).json({ success: false, message: 'Login approval has already been consumed. Please log in again.' });
        }

        if (loginReq.status === 'APPROVED') {
            const consumed = await LoginRequest.findOneAndUpdate(
                { _id: loginReq._id, status: 'APPROVED' },
                { $set: { status: 'CONSUMED' } },
                { new: true }
            ).populate('user');

            if (!consumed || !consumed.user) {
                return res.status(410).json({ success: false, message: 'Login approval has already been consumed. Please log in again.' });
            }
            if (consumed.user.status === 'Inactive' || consumed.user.status === 'Suspended') {
                return res.status(403).json({ success: false, message: 'Your account is currently inactive.' });
            }

            const token = generateUserToken(consumed.user);
            setAuthCookie(res, token);
            const userObj = consumed.user.toObject();
            delete userObj.password;

            return res.status(200).json({
                success: true,
                status: 'APPROVED',
                token,
                user: userObj
            });
        }

        res.status(200).json({
            success: true,
            status: loginReq.status,
            reason: loginReq.rejectionReason || ''
        });
    } catch (error) {
        next(error);
    }
};

// Get Pending Login Requests (Admin sees all; Parent User sees their subusers)
const getPendingLoginRequests = async (req, res, next) => {
    try {
        const filter = { status: 'PENDING' };
        if (req.user.role !== 'Admin') {
            // Parent users can only see pending requests for their subusers
            filter.parentUser = req.user._id;
        }

        const pending = await LoginRequest.find(filter)
            .sort({ requestedAt: -1 })
            .populate('user', 'name email role parentUser')
            .populate('parentUser', 'name email');

        const formatted = pending.map(r => ({
            id: String(r._id),
            user_id: r.user?._id || r.user,
            user_name: r.userName,
            user_email: r.userEmail,
            role: r.user?.role || 'User',
            parent_id: r.parentUser?._id || r.parentUser,
            parent_name: r.parentUser?.name || null,
            status: r.status,
            requested_at: r.requestedAt,
            ip_address: r.ipAddress
        }));

        res.status(200).json({ success: true, data: formatted });
    } catch (error) {
        next(error);
    }
};

// Approve Login Request (Admin or Parent User)
const approveLoginRequest = async (req, res, next) => {
    try {
        const { requestId } = req.params;
        const loginReq = await LoginRequest.findById(requestId).populate('user');

        if (!loginReq || loginReq.status !== 'PENDING') {
            return res.status(400).json({ success: false, message: 'Pending login request not found' });
        }
        if (loginReq.requestedAt && (Date.now() - new Date(loginReq.requestedAt).getTime() > 10 * 60 * 1000)) {
            loginReq.status = 'EXPIRED';
            await loginReq.save();
            return res.status(400).json({ success: false, message: 'Login request has expired' });
        }

        // Authorization check: Admin OR parent user of this subuser
        const isParent = loginReq.parentUser && String(loginReq.parentUser) === String(req.user._id);
        if (req.user.role !== 'Admin' && !isParent) {
            return res.status(403).json({ success: false, message: 'Access denied. You can only approve login requests for your own subusers.' });
        }

        loginReq.status = 'APPROVED';
        loginReq.approvedAt = new Date();
        loginReq.approvedBy = req.user._id;
        await loginReq.save();

        // Update persistent LoginLog
        await LoginLog.findOneAndUpdate(
            { requestId: String(loginReq._id) },
            {
                status: 'Approved',
                approvedBy: req.user._id,
                approverName: req.user.name,
                approvedAt: new Date()
            }
        );

        // Audit Log
        await AuditLog.create({
            actor: req.user._id,
            action: 'APPROVE_LOGIN',
            targetRequestId: String(loginReq._id),
            targetUser: loginReq.user._id,
            details: { approvedByRole: req.user.role, isParentApproval: Boolean(isParent) }
        });

        // Issue JWT token
        const token = generateUserToken(loginReq.user);
        const userObj = loginReq.user.toObject();
        delete userObj.password;

        const payload = {
            status: 'APPROVED',
            token,
            user: userObj
        };

        // Notify user via Socket/SSE
        realtimeService.notifyRequest(String(loginReq._id), 'login_approved', payload);

        res.status(200).json({ success: true, message: 'Login request approved' });
    } catch (error) {
        next(error);
    }
};

// Reject Login Request (Admin or Parent User)
const rejectLoginRequest = async (req, res, next) => {
    try {
        const { requestId } = req.params;
        const { reason } = req.body;

        const loginReq = await LoginRequest.findById(requestId);
        if (!loginReq || loginReq.status !== 'PENDING') {
            return res.status(400).json({ success: false, message: 'Pending login request not found' });
        }
        if (loginReq.requestedAt && (Date.now() - new Date(loginReq.requestedAt).getTime() > 10 * 60 * 1000)) {
            loginReq.status = 'EXPIRED';
            await loginReq.save();
            return res.status(400).json({ success: false, message: 'Login request has expired' });
        }

        // Authorization check: Admin OR parent user of this subuser
        const isParent = loginReq.parentUser && String(loginReq.parentUser) === String(req.user._id);
        if (req.user.role !== 'Admin' && !isParent) {
            return res.status(403).json({ success: false, message: 'Access denied. You can only reject login requests for your own subusers.' });
        }

        loginReq.status = 'REJECTED';
        loginReq.approvedAt = new Date();
        loginReq.approvedBy = req.user._id;
        loginReq.rejectionReason = reason || (isParent ? 'Rejected by parent user' : 'Rejected by administrator');
        await loginReq.save();

        // Update persistent LoginLog
        await LoginLog.findOneAndUpdate(
            { requestId: String(loginReq._id) },
            {
                status: 'Rejected',
                approvedBy: req.user._id,
                approverName: req.user.name,
                approvedAt: new Date(),
                rejectionReason: loginReq.rejectionReason
            }
        );

        // Audit Log
        await AuditLog.create({
            actor: req.user._id,
            action: 'REJECT_LOGIN',
            targetRequestId: String(loginReq._id),
            targetUser: loginReq.user,
            details: { reason: loginReq.rejectionReason, rejectedByRole: req.user.role, isParentRejection: Boolean(isParent) }
        });

        // Notify user via Socket/SSE
        realtimeService.notifyRequest(String(loginReq._id), 'login_rejected', {
            status: 'REJECTED',
            reason: loginReq.rejectionReason
        });

        res.status(200).json({ success: true, message: 'Login request rejected' });
    } catch (error) {
        next(error);
    }
};

// User Logout (tracks session duration and revokes active JWT via tokenVersion bump)
const logoutUser = async (req, res, next) => {
    try {
        if (req.user && req.user._id && mongoose.Types.ObjectId.isValid(String(req.user._id))) {
            if (req.user.role === 'Vendor' || req.user.isVendor) {
                await Vendor.findByIdAndUpdate(req.user._id, { $inc: { tokenVersion: 1 } }).catch(() => {});
            } else if (req.user.role === 'Guest') {
                await GuestUser.findByIdAndUpdate(req.user._id, { $inc: { tokenVersion: 1 } }).catch(() => {});
            } else {
                await User.findByIdAndUpdate(req.user._id, { $inc: { tokenVersion: 1 } }).catch(() => {});
            }

            const latestLog = await LoginLog.findOne({
                user: req.user._id,
                status: { $in: ['Success', 'Approved'] },
                logoutAt: null
            }).sort({ loginAt: -1 });

            if (latestLog) {
                const now = new Date();
                latestLog.logoutAt = now;
                latestLog.sessionDuration = Math.max(0, Math.round((now.getTime() - new Date(latestLog.loginAt).getTime()) / 1000));
                await latestLog.save();
            }
        }
        clearAuthCookie(res);
        res.status(200).json({ success: true, message: 'Logged out successfully' });
    } catch (error) {
        next(error);
    }
};

// Admin: Get Currently Online Users
const getOnlineUsers = async (req, res, next) => {
    try {
        const onlineIds = realtimeService.getOnlineUserIds();
        res.status(200).json({ success: true, data: { count: onlineIds.length, userIds: onlineIds } });
    } catch (error) {
        next(error);
    }
};

// Track active SSE connections per IP to prevent socket exhaustion
const activeSseByIp = new Map();
const MAX_SSE_PER_IP = 25;

// Realtime Events SSE Handler (Requires authenticated session OR valid LoginRequest secret)
const streamRealtimeEvents = async (req, res) => {
    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    const currentCount = activeSseByIp.get(clientIp) || 0;
    if (currentCount >= MAX_SSE_PER_IP) {
        return res.status(429).json({ success: false, message: 'Too many active realtime connections.' });
    }

    let authorizedRequestId = null;

    if (!req.user) {
        const reqId = String(req.query.requestId || '').trim();
        const secret = String(req.query.secret || '').trim();

        if (!reqId || !secret) {
            return res.status(401).json({ success: false, message: 'Authentication required for realtime event stream.' });
        }

        const loginReq = await LoginRequest.findById(reqId).select('pollSecret status').lean().catch(() => null);
        const expected = String(loginReq?.pollSecret || '');
        const isSecretValid =
            expected.length > 0 &&
            secret.length === expected.length &&
            crypto.timingSafeEqual(Buffer.from(secret), Buffer.from(expected));

        if (!loginReq || !isSecretValid) {
            return res.status(403).json({ success: false, message: 'Invalid login request credentials.' });
        }
        authorizedRequestId = String(loginReq._id);
    }

    activeSseByIp.set(clientIp, currentCount + 1);
    res.on('close', () => {
        const prev = activeSseByIp.get(clientIp) || 1;
        if (prev <= 1) activeSseByIp.delete(clientIp);
        else activeSseByIp.set(clientIp, prev - 1);
    });

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const clientId = `client_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const user = req.user || null;

    realtimeService.addClient(clientId, res, user, authorizedRequestId);

    // Initial heartbeat
    res.write(`data: ${JSON.stringify({ event: 'connected', data: { clientId } })}\n\n`);
};

// Legacy instant Guest Login disabled (requires SMS OTP via /api/users/guest/request-otp)
const guestLogin = async (req, res) => {
    return res.status(410).json({
        success: false,
        message: 'Direct guest login is disabled. Please verify with your registered mobile number via SMS OTP.'
    });
};

// [SHARED] Request SMS OTP for Guest access
const requestGuestOtp = async (req, res, next) => {
    try {
        const clientIp = req.ip || req.socket.remoteAddress || '';
        const userAgentHeader = req.headers['user-agent'] || '';
        const result = await otpService.requestGuestPhoneOtp(req.body.phone, { ip: clientIp, userAgent: userAgentHeader });
        return res.status(200).json(result);
    } catch (error) {
        const statusCode = error.status || 400;
        return res.status(statusCode).json({
            success: false,
            message: error.message,
            retryAfter: error.retryAfter
        });
    }
};

// [SHARED] Verify SMS OTP for Guest access
const verifyGuestOtp = async (req, res, next) => {
    try {
        const clientIp = req.ip || req.socket.remoteAddress || '';
        const userAgentHeader = req.headers['user-agent'] || '';
        const result = await otpService.verifyGuestPhoneOtp(req.body.phone, req.body.otp, { ip: clientIp, userAgent: userAgentHeader });
        if (result?.token) {
            setAuthCookie(res, result.token);
        }
        return res.status(200).json(result);
    } catch (error) {
        const statusCode = error.status || 400;
        return res.status(statusCode).json({
            success: false,
            message: error.message
        });
    }
};

// Pre-upload middleware: verify target user ownership BEFORE Multer persists files to disk
const authorizeUserDocumentAccess = async (req, res, next) => {
    try {
        const targetId = req.params.id;
        if (!mongoose.Types.ObjectId.isValid(targetId)) {
            return res.status(400).json({ success: false, message: 'Invalid user ID' });
        }
        const target = await User.findById(targetId).select('_id parentUser role').lean();
        if (!target) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }
        if (req.user.role !== 'Admin') {
            const isSelf = String(target._id) === String(req.user._id);
            const isParent = target.parentUser && String(target.parentUser) === String(req.user._id);
            if (!isSelf && !isParent) {
                return res.status(403).json({
                    success: false,
                    message: 'Access denied. You can only manage documents for your own account or subusers.'
                });
            }
        }
        next();
    } catch (error) {
        next(error);
    }
};

// [WEB] Upload Document to User/Subuser
const uploadDocument = async (req, res, next) => {
    try {
        const { id } = req.params;
        const { title, documentType } = req.body;
        const file = req.file;

        if (!file) {
            return res.status(400).json({ success: false, message: 'No file uploaded' });
        }

        const fileUrl = `/api/users/documents/file/${file.filename}`;

        const docData = {
            title: title || file.originalname,
            documentType: documentType || 'Other',
            fileName: file.filename,
            originalName: file.originalname,
            fileUrl,
            fileType: file.mimetype,
            fileSize: file.size,
            uploadedAt: new Date(),
            uploadedBy: req.user ? (req.user.name || req.user.email) : 'System Admin'
        };

        const updatedUser = await userService.addDocument(id, docData, req.user);
        res.status(200).json({ success: true, message: 'Document uploaded successfully', data: updatedUser });
    } catch (error) {
        if (error.message && error.message.includes('Access denied')) {
            return res.status(403).json({ success: false, message: error.message });
        }
        next(error);
    }
};

// [WEB] Delete Document from User/Subuser
const deleteDocument = async (req, res, next) => {
    try {
        const { id, docId } = req.params;
        const user = await userService.getUserById(id, req.user);
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }

        const targetDoc = (user.documents || []).find(d => String(d._id) === String(docId));
        if (targetDoc && targetDoc.fileName) {
            const { resolvedPath } = resolveSafeUploadPath([userUploadsDir], targetDoc.fileName);
            if (resolvedPath && fs.existsSync(resolvedPath)) {
                try {
                    fs.unlinkSync(resolvedPath);
                } catch (fsErr) {
                    console.error("Error removing file from disk:", fsErr);
                }
            }
        }

        const updatedUser = await userService.deleteDocument(id, docId, req.user);
        res.status(200).json({ success: true, message: 'Document deleted successfully', data: updatedUser });
    } catch (error) {
        if (error.message && error.message.includes('Access denied')) {
            return res.status(403).json({ success: false, message: error.message });
        }
        next(error);
    }
};

// [WEB] Download / Serve User Document File (sanitized against path traversal + ownership check)
const downloadDocumentFile = async (req, res, next) => {
    try {
        const { safeName: safeFilename, resolvedPath: resolvedFile } = resolveSafeUploadPath(
            [userUploadsDir],
            req.params.filename
        );
        if (!safeFilename || !resolvedFile) {
            return res.status(400).json({ success: false, message: 'Invalid filename' });
        }

        // Enforce document ownership unless Admin
        if (req.user.role !== 'Admin') {
            const ownerDoc = await User.findOne({ 'documents.fileName': safeFilename })
                .select('_id parentUser')
                .lean();
            if (!ownerDoc) {
                return res.status(404).json({ success: false, message: 'File not found' });
            }
            const isSelf = String(ownerDoc._id) === String(req.user._id);
            const isParent = ownerDoc.parentUser && String(ownerDoc.parentUser) === String(req.user._id);
            if (!isSelf && !isParent) {
                return res.status(403).json({ success: false, message: 'Access denied.' });
            }
        }

        if (!fs.existsSync(resolvedFile)) {
            return res.status(404).json({ success: false, message: 'File not found on server' });
        }

        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
        const ext = path.extname(safeFilename).toLowerCase();
        const isSafeInline = ['.pdf', '.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext);
        res.setHeader('Content-Disposition', `${isSafeInline ? 'inline' : 'attachment'}; filename="${safeFilename.replace(/"/g, '')}"`);
        res.sendFile(resolvedFile);
    } catch (error) {
        next(error);
    }
};

export const userController = {
    // [SHARED] Core User Management
    createUser,
    createSubuser,
    getUsers,
    getSubusers,
    getUserById,
    updateUser,
    updateSubuser,
    deleteUser,
    deleteSubuser,
    getCurrentUser,
    authorizeUserDocumentAccess,
    uploadDocument,
    deleteDocument,
    downloadDocumentFile,

    // [SHARED] Authentication & Multi-Device Approvals
    loginUser,
    requestOtp,
    verifyOtp,
    guestLogin,
    requestGuestOtp,
    verifyGuestOtp,
    checkLoginRequestStatus,
    getPendingLoginRequests,
    approveLoginRequest,
    rejectLoginRequest,

    // [WEB] Web Exclusive Session & Realtime Features
    logoutUser,
    getOnlineUsers,
    streamRealtimeEvents
};

