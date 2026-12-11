import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { User } from '../models/user.model.js';
import { Vendor } from '../models/vendor.model.js';
import { GuestUser } from '../models/guestUser.model.js';

/**
 * [SHARED] Authentication & RBAC Middleware
 * Enforces unified JWT verification, role-based access control, guest limits,
 * subuser hierarchy scopes, and inspection privileges for both Web and Mobile.
 */

const getGuestUser = (decoded = {}) => ({
    _id: decoded.id || 'guest_user_id',
    id: decoded.id || 'guest_user_id',
    name: decoded.name || 'Guest User',
    email: decoded.email || 'guest@lnt.com',
    phone: decoded.phone || null,
    role: 'Guest',
    user_id: 'GUEST-001',
    allowedPages: ['/qr-scanner']
});

const checkGuestExpired = async (user) => {
    if (!user || user.role !== 'Guest' || !user.phone) return false;
    try {
        const guestDoc = await GuestUser.findOne({ phone: user.phone });
        if (!guestDoc) return true;
        if (guestDoc.status === 'Expired' || guestDoc.status === 'Disabled') return true;
        if (new Date() >= new Date(guestDoc.expiresAt)) return true;
    } catch (e) {}
    return false;
};

const enforceSubuserHierarchy = async (user) => {
    if (!user || user.role !== 'Subuser' || !user.parentUser) {
        return user;
    }
    try {
        const parent = await User.findById(user.parentUser)
            .populate('projects', 'name code location')
            .populate('stores', 'name code siteName')
            .select('-password');

        if (!parent) {
            user.allowedPages = [];
            user.projects = [];
            user.stores = [];
            user.hasInspectionAccess = false;
            user.canCreateUser = false;
            return user;
        }

        const PAGE_ALIAS_TO_CANONICAL = {
            '/challans/history': '/challans',
            '/tools/scrap': '/scrap',
            '/tools/trash': '/trash',
            '/settings/reports': '/reports',
        };
        const normalizePages = (pages = []) =>
            (Array.isArray(pages) ? pages : []).map((p) => PAGE_ALIAS_TO_CANONICAL[p] || p);

        const parentAllowedPages = parent.role === 'Admin'
            ? ['/qr-scanner', '/scanner', '/dashboard', '/projects', '/stores', '/tools', '/challans', '/scrap', '/profiles', '/trash', '/reports', '/settings']
            : normalizePages(parent.allowedPages || []);
        user.allowedPages = normalizePages(user.allowedPages || []).filter(
            p => p !== '/users' && (p === '/qr-scanner' || p === '/scanner' || parentAllowedPages.includes(p))
        );
        if (!user.allowedPages.includes('/qr-scanner')) {
            user.allowedPages.unshift('/qr-scanner');
        }

        if (parent.role !== 'Admin') {
            const parentProjIds = (parent.projects || []).map(p => String(p._id || p));
            user.projects = (user.projects || []).filter(p => parentProjIds.includes(String(p._id || p)));

            const parentStoreIds = (parent.stores || []).map(s => String(s._id || s));
            user.stores = (user.stores || []).filter(s => parentStoreIds.includes(String(s._id || s)));

            user.hasInspectionAccess = Boolean(user.hasInspectionAccess && parent.hasInspectionAccess);
        }
        user.canCreateUser = false;
    } catch (e) {
        // Fallback safely
    }
    return user;
};

export const attachUser = async (req, res, next) => {
    try {
        if (mongoose.connection.readyState !== 1) {
            return next();
        }

        let token;
        const authHeader = req.headers.authorization;
        if (authHeader && authHeader.startsWith('Bearer ')) {
            token = authHeader.split(' ')[1];
        }

        if (token) {
            const decoded = jwt.verify(token, env.JWT_SECRET);
            let user = null;

            if (decoded.role === 'Guest') {
                user = getGuestUser(decoded);
            } else if (mongoose.Types.ObjectId.isValid(decoded.id)) {
                const dbUser = await User.findById(decoded.id)
                    .populate('projects', 'name code location')
                    .populate('stores', 'name code siteName')
                    .select('-password');
                if (dbUser && dbUser.status !== 'Inactive' && dbUser.status !== 'Suspended' && (decoded.tv ?? 0) === (dbUser.tokenVersion ?? 0)) {
                    user = dbUser;
                    if (user.role === 'Subuser') {
                        await enforceSubuserHierarchy(user);
                    }
                }
            }

            if (!user && (decoded.role === 'Vendor' || decoded.isVendor) && mongoose.Types.ObjectId.isValid(decoded.id)) {
                const vendor = await Vendor.findById(decoded.id)
                    .populate('projects', 'name code location')
                    .populate('stores', 'name code siteName')
                    .select('-password');
                if (vendor && vendor.status !== 'Inactive' && vendor.status !== 'Suspended') {
                    user = {
                        _id: vendor._id,
                        id: vendor._id.toString(),
                        name: vendor.name,
                        email: vendor.contactEmail || vendor.email || '',
                        phonenumber: vendor.contactPhone || '',
                        role: 'Vendor',
                        isVendor: true,
                        vendorCode: vendor.vendorCode,
                        contactPerson: vendor.contactPerson,
                        gstNumber: vendor.gstNumber,
                        allowedPages: vendor.allowedPages || ['/projects', '/stores', '/tools'],
                        projects: vendor.projects || [],
                        stores: vendor.stores || []
                    };
                }
            }

            if (user) {
                req.user = user;
            }
        }
    } catch (error) {
        // Token invalid or expired; proceed without req.user
    }
    next();
};

export const authenticate = async (req, res, next) => {
    try {
        if (req.user) {
            if (req.user.role === 'Guest') {
                if (await checkGuestExpired(req.user)) {
                    return res.status(403).json({
                        success: false,
                        message: 'Your guest account has expired. Please contact your administrator to extend your access.'
                    });
                }
                const path = req.originalUrl.split('?')[0];
                const allowed = ['/api/users/me', '/api/tools/lookup-validity'];
                const isAllowed = allowed.some(p => path === p || path.startsWith('/api/tools/lookup-validity'));
                if (!isAllowed) {
                    return res.status(403).json({
                        success: false,
                        message: 'Access denied. Guest users are restricted to the QR Scanner tool lookup only.'
                    });
                }
            }
            return next();
        }

        let token;
        const authHeader = req.headers.authorization;
        if (authHeader && authHeader.startsWith('Bearer ')) {
            token = authHeader.split(' ')[1];
        }
        // Fallback: accept token from query param (needed for SSE/EventSource which can't set headers)
        if (!token && req.query.token) {
            token = req.query.token;
        }

        if (!token) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required. Please log in.'
            });
        }

        if (mongoose.connection.readyState !== 1) {
            return res.status(503).json({
                success: false,
                message: 'Database connection initializing. Please try again in a moment.'
            });
        }

        const decoded = jwt.verify(token, env.JWT_SECRET);
        let user = null;

        if (decoded.role === 'Guest') {
            user = getGuestUser(decoded);
        } else if (mongoose.Types.ObjectId.isValid(decoded.id)) {
            const dbUser = await User.findById(decoded.id)
                .populate('projects', 'name code location')
                .populate('stores', 'name code siteName')
                .select('-password');
            if (dbUser) {
                if (dbUser.status === 'Inactive' || dbUser.status === 'Suspended') {
                    return res.status(403).json({
                        success: false,
                        message: 'Your account is currently inactive. Please contact the administrator.'
                    });
                }
                if ((decoded.tv ?? 0) !== (dbUser.tokenVersion ?? 0)) {
                    return res.status(401).json({
                        success: false,
                        message: 'Session has been invalidated. Please log in again.'
                    });
                }
                user = dbUser;
                if (user.role === 'Subuser') {
                    await enforceSubuserHierarchy(user);
                }
            }
        }

        if (!user && (decoded.role === 'Vendor' || decoded.isVendor) && mongoose.Types.ObjectId.isValid(decoded.id)) {
            const vendor = await Vendor.findById(decoded.id)
                .populate('projects', 'name code location')
                .populate('stores', 'name code siteName')
                .select('-password');
            if (vendor) {
                if (vendor.status === 'Inactive' || vendor.status === 'Suspended') {
                    return res.status(403).json({
                        success: false,
                        message: 'Vendor account is inactive. Please contact administrator.'
                    });
                }
                user = {
                    _id: vendor._id,
                    id: vendor._id.toString(),
                    name: vendor.name,
                    email: vendor.contactEmail || vendor.email || '',
                    phonenumber: vendor.contactPhone || '',
                    role: 'Vendor',
                    isVendor: true,
                    vendorCode: vendor.vendorCode,
                    contactPerson: vendor.contactPerson,
                    gstNumber: vendor.gstNumber,
                    allowedPages: vendor.allowedPages || ['/projects', '/stores', '/tools'],
                    projects: vendor.projects || [],
                    stores: vendor.stores || []
                };
            }
        }

        if (!user) {
            return res.status(401).json({
                success: false,
                message: 'User session invalid or user no longer exists.'
            });
        }

        if (user.role === 'Guest') {
            if (await checkGuestExpired(user)) {
                return res.status(403).json({
                    success: false,
                    message: 'Your guest account has expired. Please contact your administrator to extend your access.'
                });
            }
            const path = req.originalUrl.split('?')[0];
            const allowed = ['/api/users/me', '/api/tools/lookup-validity'];
            const isAllowed = allowed.some(p => path === p || path.startsWith('/api/tools/lookup-validity'));
            if (!isAllowed) {
                return res.status(403).json({
                    success: false,
                    message: 'Access denied. Guest users are restricted to the QR Scanner tool lookup only.'
                });
            }
        }

        req.user = user;
        next();
    } catch (error) {
        return res.status(401).json({
            success: false,
            message: 'Invalid or expired token.'
        });
    }
};

export const requireAdmin = (req, res, next) => {
    if (!req.user || req.user.role !== 'Admin') {
        return res.status(403).json({
            success: false,
            message: 'Access denied. Admin privileges required.'
        });
    }
    next();
};

export const requireCreateUserPermission = (req, res, next) => {
    if (!req.user) {
        return res.status(401).json({ success: false, message: 'Authentication required' });
    }
    if (req.user.role === 'Admin' || req.user.canCreateUser) {
        return next();
    }
    return res.status(403).json({
        success: false,
        message: 'Access denied. You do not have permission to create or manage users.'
    });
};

export const restrictGuestAccess = (req, res, next) => {
    if (req.user && req.user.role === 'Guest') {
        const allowedPaths = [
            '/api/users/me',
            '/api/tools/lookup-validity'
        ];
        const path = req.originalUrl.split('?')[0];
        const isAllowed = allowedPaths.some(p => path === p || path.startsWith('/api/tools/lookup-validity'));
        if (!isAllowed) {
            return res.status(403).json({
                success: false,
                message: 'Access denied. Guest users are restricted to the QR Scanner tool lookup only.'
            });
        }
    }
    next();
};

export const requirePagePermission = (pagePrefix) => {
    return (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({ success: false, message: 'Authentication required' });
        }
        // Guest users are strictly restricted to /qr-scanner
        if (req.user.role === 'Guest') {
            if (pagePrefix === "/qr-scanner") {
                return next();
            }
            return res.status(403).json({
                success: false,
                message: "Access denied. Guest users are restricted to the QR Scanner page only."
            });
        }
        // Admin users have unrestricted access to all pages and features by default
        if (req.user.role === 'Admin') {
            return next();
        }
        // QR Scanner is always permitted to all authenticated users
        if (pagePrefix === "/qr-scanner" || pagePrefix === "/scanner") {
            return next();
        }

        // Vendor users have access to assigned Projects, Stores, Tools, and QR Scanner
        if (req.user.role === 'Vendor') {
            if (pagePrefix === "/projects" || pagePrefix === "/stores" || pagePrefix === "/tools" || pagePrefix === "/qr-scanner" || pagePrefix === "/scanner") {
                return next();
            }
            return res.status(403).json({
                success: false,
                message: "Access denied. Vendor access is restricted to assigned Delivery Challan modules."
            });
        }
        // Normal users must have the pagePrefix in their allowedPages array (including aliases)
        const PAGE_ALIAS_MAP = {
            '/challans': ['/challans', '/challans/history'],
            '/scrap': ['/scrap', '/tools/scrap'],
            '/trash': ['/trash', '/tools/trash'],
            '/reports': ['/reports', '/settings/reports'],
            '/stores': ['/stores', '/tools', '/projects'],
            '/tools': ['/tools', '/stores', '/projects'],
        };
        const allowed = req.user.allowedPages || [];
        const candidates = PAGE_ALIAS_MAP[pagePrefix] || [pagePrefix];
        if (!candidates.some((p) => allowed.includes(p))) {
            return res.status(403).json({
                success: false,
                message: `Access denied. You do not have permission to view or interact with ${pagePrefix}.`
            });
        }
        next();
    };
};

export const requireInspectionPermission = (req, res, next) => {
    if (!req.user) {
        return res.status(401).json({ success: false, message: 'Authentication required' });
    }
    if (req.user.role === 'Admin' || req.user.hasInspectionAccess) {
        return next();
    }
    return res.status(403).json({
        success: false,
        message: 'Access denied: You do not have permission to perform tool inspections. Inspection access is required.'
    });
};

export const restrictInspectionUser = (actionName = 'perform this action') => {
    return (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({ success: false, message: 'Authentication required' });
        }
        // Admins are never restricted
        if (req.user.role === 'Admin') {
            return next();
        }
        // Users with Inspection access are restricted from non-inspection operational actions
        if (req.user.hasInspectionAccess) {
            return res.status(403).json({
                success: false,
                message: `Access denied: Users with Inspection access are restricted from ${actionName}.`
            });
        }
        next();
    };
};
