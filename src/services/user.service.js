import { User } from '../models/user.model.js';
import { safeObjectId, safeString, stripDangerousKeys } from '../utils/security.util.js';

/**
 * [SHARED] User Service
 * Business logic and database operations for Users, Subusers, Roles, and Permission enforcement.
 * Consumed by both Web Application (auth.service.ts, user.service.ts) and Mobile App (authService.ts, userService.ts).
 */

const ALL_ADMIN_PAGES = [
    '/qr-scanner',
    '/scanner',
    '/dashboard',
    '/projects',
    '/stores',
    '/tools',
    '/challans',
    '/scrap',
    '/profiles',
    '/trash',
    '/reports',
    '/users',
    '/settings',
];

const PAGE_ALIAS_TO_CANONICAL = {
    '/challans/history': '/challans',
    '/tools/scrap': '/scrap',
    '/tools/trash': '/trash',
    '/settings/reports': '/reports',
};

const normalizeAllowedPages = (pages = []) => {
    const normalized = new Set();
    (Array.isArray(pages) ? pages : []).forEach((p) => {
        if (typeof p !== 'string' || !p.trim()) return;
        normalized.add(PAGE_ALIAS_TO_CANONICAL[p] || p);
    });
    return Array.from(normalized);
};

const enforcePagePermissions = (data, existingRole = 'User', existingAllowedPages = []) => {
    const role = data.role || existingRole;
    if (role === 'Admin') {
        data.allowedPages = [...ALL_ADMIN_PAGES];
        data.hasInspectionAccess = true;
        return;
    }
    if (role === 'Vendor') {
        data.allowedPages = ['/qr-scanner', '/scanner', '/stores', '/tools'];
        return;
    }
    // If allowedPages not provided in update payload, preserve existing allowedPages
    if (data.allowedPages === undefined && existingAllowedPages && existingAllowedPages.length > 0) {
        data.allowedPages = [...existingAllowedPages];
    }
    if (!data.allowedPages) {
        data.allowedPages = [...(existingAllowedPages || [])];
    }
    data.allowedPages = normalizeAllowedPages(data.allowedPages);
    // Scanner is always permanently permitted to all users
    if (!data.allowedPages.includes('/qr-scanner')) {
        data.allowedPages.unshift('/qr-scanner');
    }
    if (!data.allowedPages.includes('/scanner')) {
        data.allowedPages.push('/scanner');
    }
    if (role === 'Subuser') {
        data.allowedPages = data.allowedPages.filter((p) => p !== '/users');
    }
    if (Array.isArray(data.projects) && data.projects.length > 0) {
        if (!data.allowedPages.includes('/projects')) {
            data.allowedPages.push('/projects');
        }
    }
    if (data.allowedPages.includes('/projects')) {
        if (!data.allowedPages.includes('/stores')) {
            data.allowedPages.push('/stores');
        }
        if (!data.allowedPages.includes('/tools')) {
            data.allowedPages.push('/tools');
        }
    } else {
        data.allowedPages = data.allowedPages.filter((p) => p !== '/stores' && p !== '/tools');
    }
};

const createUniqueConflictError = (message) => {
    const err = new Error(message);
    err.statusCode = 409;
    return err;
};

const getPhoneLookupVariants = (rawPhone) => {
    const trimmed = String(rawPhone || '').trim();
    if (!trimmed) return [];
    const variants = new Set([trimmed]);
    const digits = trimmed.replace(/\D/g, '');
    if (digits.length === 10) {
        variants.add(digits);
        variants.add(`+91${digits}`);
        variants.add(`91${digits}`);
    } else if (digits.length === 12 && digits.startsWith('91')) {
        const last10 = digits.slice(-10);
        variants.add(last10);
        variants.add(`+91${last10}`);
        variants.add(`91${last10}`);
    }
    return Array.from(variants);
};

const assertUniqueUserFields = async (payload = {}, excludeUserId = null) => {
    const idExclusion = excludeUserId ? { _id: { $ne: excludeUserId } } : {};

    if (payload.email) {
        const cleanEmail = String(payload.email).trim().toLowerCase();
        if (cleanEmail) {
            const existingEmail = await User.findOne({ email: cleanEmail, ...idExclusion }).select('_id').lean();
            if (existingEmail) {
                throw createUniqueConflictError('This email address is already registered to another user.');
            }
        }
    }

    const rawPhone = payload.phonenumber !== undefined ? payload.phonenumber : payload.phone;
    if (rawPhone !== undefined) {
        const cleanPhone = String(rawPhone || '').trim();
        if (cleanPhone) {
            const variants = getPhoneLookupVariants(cleanPhone);
            const existingPhone = await User.findOne({
                phonenumber: { $in: variants },
                ...idExclusion
            }).select('_id').lean();
            if (existingPhone) {
                throw createUniqueConflictError('This phone number is already registered to another user.');
            }
        }
    }

    if (payload.user_id) {
        const cleanUserId = String(payload.user_id).trim();
        if (cleanUserId) {
            const existingId = await User.findOne({ user_id: cleanUserId, ...idExclusion }).select('_id').lean();
            if (existingId) {
                throw createUniqueConflictError('This User ID is already assigned to another user.');
            }
        }
    }
};

const createUser = async (userData) => {
    const safeData = stripDangerousKeys(userData, ['documents']);
    if (safeData.email) safeData.email = String(safeData.email).trim().toLowerCase();
    if (safeData.phonenumber !== undefined) safeData.phonenumber = String(safeData.phonenumber || '').trim();
    if (safeData.user_id !== undefined) safeData.user_id = String(safeData.user_id || '').trim();

    enforcePagePermissions(safeData, safeData.role || 'User');
    await assertUniqueUserFields(safeData);

    if (!safeData.user_id) {
        let generatedId = 'EMP-' + Math.floor(10000 + Math.random() * 90000);
        while (await User.findOne({ user_id: generatedId })) {
            generatedId = 'EMP-' + Math.floor(10000 + Math.random() * 90000);
        }
        safeData.user_id = generatedId;
    }
    if (!safeData.name || !String(safeData.name).trim()) {
        safeData.name = (safeData.email ? String(safeData.email).split('@')[0] : 'User');
    }
    const user = new User(safeData);
    await user.save();
    return await User.findById(user._id)
        .populate('projects', 'name code location')
        .populate('stores', 'name code siteName')
        .populate('parentUser', 'name email user_id');
};

const createSubuser = async (subuserData, actor) => {
    const parentUser = actor.role === 'Admin' && subuserData.parentUser
        ? await User.findById(subuserData.parentUser)
        : await User.findById(actor._id);

    if (!parentUser) {
        throw new Error('Parent user account not found.');
    }

    const parentHasUsersPage = Array.isArray(parentUser.allowedPages) && parentUser.allowedPages.some(p => {
        const s = String(p || '').trim().toLowerCase();
        return s === '/users' || s.startsWith('/users/');
    });
    if (actor.role !== 'Admin' && (parentUser.role === 'Subuser' || (!parentUser.canCreateUser && !parentHasUsersPage))) {
        throw new Error('User does not have permission to create subusers.');
    }

    const data = stripDangerousKeys(subuserData, ['documents', 'role', 'parentUser', 'canCreateUser']);
    if (data.email) data.email = String(data.email).trim().toLowerCase();
    if (data.phonenumber !== undefined) data.phonenumber = String(data.phonenumber || '').trim();
    if (data.user_id !== undefined) data.user_id = String(data.user_id || '').trim();
    data.role = 'Subuser';
    data.parentUser = parentUser._id;
    data.canCreateUser = false; // Subusers can never create users

    await assertUniqueUserFields(data);

    // Enforce hierarchy: subuser permissions must be a subset of parent permissions
    if (parentUser.role !== 'Admin') {
        const parentPages = normalizeAllowedPages(parentUser.allowedPages || []);
        data.allowedPages = normalizeAllowedPages(data.allowedPages || [])
            .filter(p => p !== '/users' && (p === '/qr-scanner' || p === '/scanner' || parentPages.includes(p)));
        if (!data.allowedPages.includes('/qr-scanner')) {
            data.allowedPages.unshift('/qr-scanner');
        }
        if (!data.allowedPages.includes('/scanner')) {
            data.allowedPages.push('/scanner');
        }

        const parentProjIds = (parentUser.projects || []).map(p => String(p._id || p));
        data.projects = (data.projects || []).filter(p => parentProjIds.includes(String(p)));

        const parentStoreIds = (parentUser.stores || []).map(s => String(s._id || s));
        data.stores = (data.stores || []).filter(s => parentStoreIds.includes(String(s)));

        data.hasInspectionAccess = Boolean(data.hasInspectionAccess && parentUser.hasInspectionAccess);
    } else {
        data.allowedPages = normalizeAllowedPages(data.allowedPages || []).filter(p => p !== '/users');
        if (!data.allowedPages.includes('/qr-scanner')) {
            data.allowedPages.unshift('/qr-scanner');
        }
        if (!data.allowedPages.includes('/scanner')) {
            data.allowedPages.push('/scanner');
        }
    }
    if (
        Array.isArray(data.projects) &&
        data.projects.length > 0 &&
        (parentUser.role === 'Admin' || normalizeAllowedPages(parentUser.allowedPages || []).includes('/projects'))
    ) {
        if (!data.allowedPages.includes('/projects')) data.allowedPages.push('/projects');
    }
    if (data.allowedPages.includes('/projects')) {
        if (!data.allowedPages.includes('/stores')) data.allowedPages.push('/stores');
        if (!data.allowedPages.includes('/tools')) data.allowedPages.push('/tools');
    } else {
        data.allowedPages = data.allowedPages.filter(p => p !== '/stores' && p !== '/tools');
    }

    const user = new User(data);
    await user.save();

    return await User.findById(user._id)
        .populate('projects', 'name code location')
        .populate('stores', 'name code siteName')
        .populate('parentUser', 'name email user_id')
        .select('-__v -password');
};

const getUsers = async (actor = null, query = {}) => {
    const filter = {};
    if (actor && actor.role !== 'Admin') {
        // Data isolation: non-admin users only see subusers created by them
        filter.parentUser = actor._id;
    } else {
        const safeRole = safeString(query.role, '');
        if (query.type === 'internal' || query.type === 'organization') {
            filter.role = { $in: ['Admin', 'User'] };
        } else if (safeRole) {
            filter.role = safeRole;
        } else if (query.includeVendors === 'true') {
            // Keep all roles
        } else {
            // Exclude Vendors by default (Vendors belong to Subcontractor/Vendor Profiles)
            filter.role = { $nin: ['Vendor'] };
        }
    }

    return await User.find(filter)
        .populate('projects', 'name code location')
        .populate('stores', 'name code siteName')
        .populate('parentUser', 'name email user_id')
        .select('-__v -password')
        .sort({ createdAt: -1 });
};

const getSubusers = async (actor) => {
    const filter = { role: 'Subuser' };
    if (actor && actor.role !== 'Admin') {
        // Enforce data isolation: regular users only see their own subusers
        filter.parentUser = actor._id;
    }

    return await User.find(filter)
        .populate('projects', 'name code location')
        .populate('stores', 'name code siteName')
        .populate('parentUser', 'name email user_id')
        .select('-__v -password')
        .sort({ createdAt: -1 });
};

const getUserById = async (id, actor = null) => {
    const validId = safeObjectId(id);
    if (!validId) return null;
    const user = await User.findById(validId)
        .populate('projects', 'name code location')
        .populate('stores', 'name code siteName')
        .populate('parentUser', 'name email user_id')
        .select('-__v -password');

    if (!user) return null;

    // Enforce data isolation for non-admin actors: allow viewing only self or owned Subusers
    if (actor && actor.role !== 'Admin') {
        const isSelf = String(user._id) === String(actor._id);
        const parentId = user.parentUser?._id || user.parentUser;
        const isOwnedSubuser = user.role === 'Subuser' && parentId && String(parentId) === String(actor._id);
        if (!isSelf && !isOwnedSubuser) {
            throw new Error('Access denied. You do not have permission to view this user profile.');
        }
    }

    return user;
};

const getUserByEmail = async (email) => {
    return await User.findOne({ email })
        .populate('projects', 'name code location')
        .populate('stores', 'name code siteName')
        .populate('parentUser', 'name email user_id');
};

const updateUser = async (id, updateData, actor = null) => {
    const validId = safeObjectId(id);
    if (!validId) return null;
    const extraDisallowed = ['documents'];
    if (actor && actor.role !== 'Admin') {
        extraDisallowed.push('parentUser');
    }
    const data = stripDangerousKeys(updateData, extraDisallowed);
    if (data.password && data.password.trim() === '') {
        delete data.password;
    }
    const user = await User.findById(validId);
    if (!user) return null;

    // Immediately invalidate active JWTs if the account is deactivated or password is changed
    if (data.status === 'Inactive' || data.status === 'Suspended' || data.password) {
        data.tokenVersion = (user.tokenVersion ?? 0) + 1;
    }

    // Enforce data isolation if editing a subuser
    if (user.role === 'Subuser') {
        if (actor && actor.role !== 'Admin' && String(user.parentUser) !== String(actor._id)) {
            throw new Error('Access denied. You can only manage subusers created under your account.');
        }
        // Subusers can never have canCreateUser or Admin role
        data.canCreateUser = false;
        data.role = 'Subuser';

        // Check parent permissions for clamping
        const parent = await User.findById(user.parentUser);
        if (parent && parent.role !== 'Admin') {
            if (data.allowedPages) {
                const parentPages = normalizeAllowedPages(parent.allowedPages || []);
                data.allowedPages = normalizeAllowedPages(data.allowedPages)
                    .filter(p => p !== '/users' && (p === '/qr-scanner' || p === '/scanner' || parentPages.includes(p)));
                if (!data.allowedPages.includes('/qr-scanner')) {
                    data.allowedPages.unshift('/qr-scanner');
                }
                if (!data.allowedPages.includes('/scanner')) {
                    data.allowedPages.push('/scanner');
                }
            }
            if (data.projects) {
                const parentProjIds = (parent.projects || []).map(p => String(p._id || p));
                data.projects = data.projects.filter(p => parentProjIds.includes(String(p)));
            }
            if (data.stores) {
                const parentStoreIds = (parent.stores || []).map(s => String(s._id || s));
                data.stores = data.stores.filter(s => parentStoreIds.includes(String(s)));
            }
            if (data.hasInspectionAccess !== undefined) {
                data.hasInspectionAccess = Boolean(data.hasInspectionAccess && parent.hasInspectionAccess);
            }
        }
    } else if (actor && actor.role !== 'Admin') {
        throw new Error('Access denied. Only Admins can modify internal users.');
    }

    if (data.email) data.email = String(data.email).trim().toLowerCase();
    if (data.phonenumber !== undefined) data.phonenumber = String(data.phonenumber || '').trim();
    if (data.user_id !== undefined) data.user_id = String(data.user_id || '').trim();

    await assertUniqueUserFields(data, user._id);

    enforcePagePermissions(data, user.role, user.allowedPages);
    if (user.role !== 'Admin' && user.role !== 'Subuser' && data.allowedPages) {
        data.canCreateUser = normalizeAllowedPages(data.allowedPages).includes('/users');
    }
    Object.assign(user, data);
    await user.save();

    // Cascading update: If parent user's permissions were reduced, clamp child subusers
    if (user.role !== 'Admin') {
        const childSubusers = await User.find({ parentUser: user._id });
        for (const child of childSubusers) {
            let childModified = false;
            const parentPages = normalizeAllowedPages(user.allowedPages || []);
            const prunedPages = normalizeAllowedPages(child.allowedPages || []).filter(
                p => p !== '/users' && (p === '/qr-scanner' || p === '/scanner' || parentPages.includes(p))
            );
            if (!prunedPages.includes('/qr-scanner')) {
                prunedPages.unshift('/qr-scanner');
            }
            if (!prunedPages.includes('/scanner')) {
                prunedPages.push('/scanner');
            }
            if (JSON.stringify(prunedPages) !== JSON.stringify(child.allowedPages || [])) {
                child.allowedPages = prunedPages;
                childModified = true;
            }

            const parentProjIds = (user.projects || []).map(p => String(p._id || p));
            const prunedProjs = (child.projects || []).filter(p => parentProjIds.includes(String(p)));
            if (prunedProjs.length !== (child.projects || []).length) {
                child.projects = prunedProjs;
                childModified = true;
            }

            const parentStoreIds = (user.stores || []).map(s => String(s._id || s));
            const prunedStores = (child.stores || []).filter(s => parentStoreIds.includes(String(s)));
            if (prunedStores.length !== (child.stores || []).length) {
                child.stores = prunedStores;
                childModified = true;
            }

            if (!user.hasInspectionAccess && child.hasInspectionAccess) {
                child.hasInspectionAccess = false;
                childModified = true;
            }

            if (childModified) {
                await child.save();
            }
        }
    }

    return await User.findById(user._id)
        .populate('projects', 'name code location')
        .populate('stores', 'name code siteName')
        .populate('parentUser', 'name email user_id')
        .select('-__v -password');
};

const deleteUser = async (id, actor = null) => {
    const validId = safeObjectId(id);
    if (!validId) return null;
    const user = await User.findById(validId);
    if (!user) return null;

    if (actor && actor.role !== 'Admin') {
        if (user.role === 'Subuser' && String(user.parentUser) !== String(actor._id)) {
            throw new Error('Access denied. You can only delete your own subusers.');
        }
        if (user.role !== 'Subuser') {
            throw new Error('Access denied. You can only delete your own subusers.');
        }
    }

    // If deleting a parent user, cascade delete child subusers
    await User.deleteMany({ parentUser: validId });

    return await User.findByIdAndDelete(validId);
};

const addDocument = async (userId, docData, actor = null) => {
    const user = await User.findById(userId);
    if (!user) {
        throw new Error('User not found');
    }
    // Authorization check
    if (actor && actor.role !== 'Admin') {
        const isSelf = String(user._id) === String(actor._id);
        const isParent = user.parentUser && String(user.parentUser) === String(actor._id);
        if (!isSelf && !isParent) {
            throw new Error('Access denied. You can only manage documents for your own account or subusers.');
        }
    }
    if (!user.documents) {
        user.documents = [];
    }
    user.documents.push(docData);
    await user.save();
    return await User.findById(user._id)
        .populate('projects', 'name code location')
        .populate('stores', 'name code siteName')
        .populate('parentUser', 'name email user_id')
        .select('-__v -password');
};

const deleteDocument = async (userId, docId, actor = null) => {
    const user = await User.findById(userId);
    if (!user) {
        throw new Error('User not found');
    }
    // Authorization check
    if (actor && actor.role !== 'Admin') {
        const isSelf = String(user._id) === String(actor._id);
        const isParent = user.parentUser && String(user.parentUser) === String(actor._id);
        if (!isSelf && !isParent) {
            throw new Error('Access denied. You can only manage documents for your own account or subusers.');
        }
    }
    user.documents = (user.documents || []).filter(d => String(d._id) !== String(docId));
    await user.save();
    return await User.findById(user._id)
        .populate('projects', 'name code location')
        .populate('stores', 'name code siteName')
        .populate('parentUser', 'name email user_id')
        .select('-__v -password');
};

export const userService = {
    createUser,
    createSubuser,
    getUsers,
    getSubusers,
    getUserById,
    getUserByEmail,
    updateUser,
    deleteUser,
    addDocument,
    deleteDocument
};

