import mongoose from 'mongoose';
import { Tool } from '../models/tool.model.js';
import { Project } from '../models/project.model.js';
import { Store } from '../models/store.model.js';
import { Challan } from '../models/challan.model.js';
import { ToolMovement } from '../models/toolMovement.model.js';
import ToolAuditLog from '../models/toolAuditLog.model.js';
import { escapeRegex, extractIdStrings, safeString } from '../utils/security.util.js';
import { MissingTool } from '../models/missingTool.model.js';
import { getVendorAssignedScope } from '../utils/vendorScope.js';
import { triggerBackgroundChallanReconciliation } from './challan.service.js';

/**
 * [SHARED] Dashboard & Analytics Service
 * Aggregates enterprise statistics, tool status metrics, movement charts, and validity extension.
 * Consumed by both Web Application (dashboard.service.ts) and Mobile App (dashboardService.ts).
 */

// In-Memory Dashboard Cache (TTL: 45 seconds)
const dashboardCache = new Map();
const DASHBOARD_CACHE_TTL_MS = 45 * 1000;

export const invalidateDashboardCache = () => {
    dashboardCache.clear();
};

const getCacheKey = (filters = {}, user = null) => {
    const userScope = user
        ? `${user.role || ''}_${user._id || user.id || ''}_${(user.stores || []).length}_${(user.projects || []).length}`
        : 'public';
    return `${userScope}:${JSON.stringify(filters)}`;
};

const buildCreatorClauses = (targetUser, prefix) => {
    const clauses = [];
    const uid = targetUser?._id || targetUser?.id;
    if (uid && mongoose.Types.ObjectId.isValid(String(uid))) {
        clauses.push({ [`${prefix}._id`]: new mongoose.Types.ObjectId(String(uid)) });
    }
    if (uid) {
        clauses.push({ [`${prefix}._id`]: String(uid) });
    }
    const normalizedEmail = String(targetUser?.email || '').toLowerCase().trim();
    if (normalizedEmail && normalizedEmail !== 'system@landt.com' && normalizedEmail !== 'admin@landt.com') {
        const escapedEmail = normalizedEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const emailRegex = new RegExp(`^${escapedEmail}$`, 'i');
        clauses.push({ [`${prefix}._id`]: null, [`${prefix}.email`]: emailRegex });
        clauses.push({ [`${prefix}._id`]: { $exists: false }, [`${prefix}.email`]: emailRegex });
    }
    return clauses;
};

/**
 * [SHARED] getDashboardStats - Calculate total counts, category distribution, DC/RC status, and alerts
 */
export const getDashboardStats = async (filters = {}, user = null) => {
    // Check in-memory cache first for sub-millisecond response
    const bypassCache = filters.bypassCache === true || filters.bypassCache === 'true';
    const cacheKey = getCacheKey(filters, user);

    if (!bypassCache) {
        const cached = dashboardCache.get(cacheKey);
        if (cached && (Date.now() - cached.timestamp < DASHBOARD_CACHE_TTL_MS)) {
            return cached.data;
        }
    }

    // Self-healing: trigger throttled background reconciliation without blocking dashboard response
    triggerBackgroundChallanReconciliation();

    const {
        division,
        project: projectId,
        store: storeId,
        hub: hubId,
        category,
        status,
        startDate,
        endDate
    } = filters;

    let isRestrictedUser = false;
    let allowedStoreObjectIds = null;
    let allowedProjectObjectIds = null;
    let allowedToolObjectIds = null;

    if (user && user.role === 'Vendor') {
        isRestrictedUser = true;
        const scope = await getVendorAssignedScope(user);
        allowedToolObjectIds = scope.assignedToolObjectIds;
        allowedStoreObjectIds = scope.assignedStoreObjectIds;
        allowedProjectObjectIds = scope.assignedProjectObjectIds;
    } else if (user && user.role !== 'Admin') {
        isRestrictedUser = true;
        const assignedStoreIds = (user.stores || []).map(s => {
            if (!s) return '';
            if (typeof s === 'object' && s._id) return s._id.toString();
            return s.toString();
        }).filter(Boolean);

        const assignedProjectIds = (user.projects || []).map(p => {
            if (!p) return '';
            if (typeof p === 'object' && p._id) return p._id.toString();
            return p.toString();
        }).filter(Boolean);

        if (assignedStoreIds.length > 0) {
            allowedStoreObjectIds = assignedStoreIds.map(id => new mongoose.Types.ObjectId(id));
            if (assignedProjectIds.length > 0) {
                allowedProjectObjectIds = assignedProjectIds.map(id => new mongoose.Types.ObjectId(id));
            }
        } else if (assignedProjectIds.length > 0) {
            allowedProjectObjectIds = assignedProjectIds.map(id => new mongoose.Types.ObjectId(id));
            const projStores = await Store.find({ project: { $in: allowedProjectObjectIds } }).select('_id').lean();
            allowedStoreObjectIds = projStores.map(s => s._id);
        } else {
            allowedStoreObjectIds = [];
            allowedProjectObjectIds = [];
        }
    }

    // Build Tool query
    const query = { isDeleted: { $ne: true }, isScrapped: { $ne: true } };

    if (isRestrictedUser) {
        if (allowedToolObjectIds !== null) {
            query._id = { $in: allowedToolObjectIds };
        }
        if (allowedStoreObjectIds !== null) {
            if (storeId && storeId !== 'All' && mongoose.Types.ObjectId.isValid(storeId)) {
                const storeObjId = new mongoose.Types.ObjectId(storeId);
                const isAllowed = allowedStoreObjectIds.some(id => id.equals(storeObjId));
                if (isAllowed) {
                    query.currentSite = storeObjId;
                } else {
                    query.currentSite = { $in: [] };
                }
            } else {
                query.currentSite = { $in: allowedStoreObjectIds };
            }
        }
        if (allowedProjectObjectIds !== null && allowedProjectObjectIds.length > 0) {
            if (projectId && projectId !== 'All' && mongoose.Types.ObjectId.isValid(projectId)) {
                const projObjId = new mongoose.Types.ObjectId(projectId);
                const isAllowed = allowedProjectObjectIds.some(id => id.equals(projObjId));
                if (isAllowed) {
                    query.project = projObjId;
                } else {
                    query.project = { $in: [] };
                }
            } else {
                query.project = { $in: allowedProjectObjectIds };
            }
        }
    } else {
        // Admin or unrestricted
        if (projectId && projectId !== 'All' && mongoose.Types.ObjectId.isValid(projectId)) {
            query.project = new mongoose.Types.ObjectId(projectId);
        }

        if (storeId && storeId !== 'All' && mongoose.Types.ObjectId.isValid(storeId)) {
            query.currentSite = new mongoose.Types.ObjectId(storeId);
        }
    }

    const safeDivision = safeString(division, 'All');
    if (safeDivision && safeDivision !== 'All') {
        query.division = safeDivision;
    }

    if (hubId && hubId !== 'All' && mongoose.Types.ObjectId.isValid(hubId)) {
        query.hub = new mongoose.Types.ObjectId(hubId);
    }

    const safeCategory = safeString(category, 'All');
    if (safeCategory && safeCategory !== 'All') {
        query.toolType = { $regex: `^${escapeRegex(safeCategory)}$`, $options: 'i' };
    }

    if (startDate || endDate) {
        query.createdAt = {};
        if (startDate) query.createdAt.$gte = new Date(startDate);
        if (endDate) query.createdAt.$lte = new Date(endDate);
    }

    // 1. Fetch stores and projects scoped to user access
    let storesFilter = {};
    if (isRestrictedUser && allowedStoreObjectIds !== null) {
        storesFilter._id = { $in: allowedStoreObjectIds };
    }

    const allStores = await Store.find(storesFilter).populate('project').lean();

    let projectsFilter = {};
    if (isRestrictedUser) {
        if (allowedProjectObjectIds && allowedProjectObjectIds.length > 0) {
            projectsFilter._id = { $in: allowedProjectObjectIds };
        } else if (allowedStoreObjectIds && allowedStoreObjectIds.length > 0) {
            const derivedProjIds = allStores.map(s => s.project && (s.project._id || s.project)).filter(Boolean);
            projectsFilter._id = { $in: derivedProjIds };
        } else {
            projectsFilter._id = { $in: [] };
        }
    }

    // Build scrap query matching filters
    const scrapQuery = { isDeleted: { $ne: true }, isScrapped: true };
    if (query._id) scrapQuery._id = query._id;
    if (query.project) scrapQuery.project = query.project;
    if (query.currentSite) scrapQuery.currentSite = query.currentSite;
    if (query.division) scrapQuery.division = query.division;
    if (query.hub) scrapQuery.hub = query.hub;

    // Build challan scope query:
    // - Admin: sees all challans across all users and admins
    // - Vendor: sees challans assigned to their vendor account
    // - User / Subuser: sees only challans created by that logged-in user
    const challanQuery = {};
    if (user && user.role === 'Vendor') {
        challanQuery['vendor._id'] = user._id;
    } else if (user && user.role !== 'Admin') {
        const creatorClauses = buildCreatorClauses(user, 'createdBy');
        challanQuery.$and = challanQuery.$and || [];
        challanQuery.$and.push(creatorClauses.length > 0 ? { $or: creatorClauses } : { _id: null });
    }
    if (projectId && projectId !== 'All' && mongoose.Types.ObjectId.isValid(projectId)) {
        challanQuery['project._id'] = new mongoose.Types.ObjectId(projectId);
    }
    if (storeId && storeId !== 'All' && mongoose.Types.ObjectId.isValid(storeId)) {
        const sIdObj = new mongoose.Types.ObjectId(storeId);
        challanQuery.$and = challanQuery.$and || [];
        challanQuery.$and.push({
            $or: [
                { store: sIdObj },
                { 'sourceStore._id': sIdObj },
                { 'destinationStore._id': sIdObj }
            ]
        });
    }

    // 2. Fetch tools, projects, scrap count, and challans concurrently (optimized projection)
    const [tools, allProjects, scrapCount, challansList] = await Promise.all([
        Tool.find(query)
            .select('status manufactureDate dateOfSupply createdAt updatedAt lifeExtensionYears nextInspectionDueDate toolId description project currentSite hub')
            .populate('project', 'name projectCode division')
            .populate('currentSite', 'name location type division')
            .populate('hub', 'name location')
            .lean(),
        Project.find(projectsFilter).select('name projectCode division').lean(),
        Tool.countDocuments(scrapQuery),
        Challan.find(challanQuery)
            .select('challanNumber challanType status isScrapDC isStoreTransfer challanDate createdAt toolCount')
            .sort({ createdAt: -1 })
            .lean()
    ]);

    const now = new Date();
    const norm = (s) => (s || '').toLowerCase().trim();
    const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
    const alertCutoffTime = now.getTime() - ONE_WEEK_MS;
    const isWithinOneWeek = (dateVal) => {
        if (!dateVal) return false;
        const ts = new Date(dateVal).getTime();
        if (isNaN(ts)) return false;
        return ts >= alertCutoffTime;
    };

    const toolIds = tools.map(t => t._id);
    const missingToolIds = tools
        .filter(t => norm(t.status) === 'missing')
        .map(t => t._id);

    // Recent Operational Activity scoping:
    // - Admin: sees all activity across all users & admins
    // - Vendor: sees movements/logs for vendor-assigned tools
    // - User / Subuser: sees only their own movements & audit logs
    let movementQuery = {};
    let auditQuery = {};
    if (user && user.role === 'Vendor') {
        movementQuery = { tool: { $in: toolIds } };
        auditQuery = { 'snapshots._id': { $in: toolIds } };
    } else if (user && user.role !== 'Admin') {
        const uid = user._id || user.id;
        const userChallanNumbers = (challansList || []).map(c => c.challanNumber).filter(Boolean);
        const movementOr = [];
        if (uid && mongoose.Types.ObjectId.isValid(String(uid))) {
            movementOr.push({ userId: new mongoose.Types.ObjectId(String(uid)) });
        }
        if (uid) {
            movementOr.push({ userId: String(uid) });
        }
        if (userChallanNumbers.length > 0) {
            movementOr.push({
                $or: [{ userId: null }, { userId: { $exists: false } }],
                referenceNumber: { $in: userChallanNumbers }
            });
        }
        movementQuery = movementOr.length > 0 ? { $or: movementOr } : { _id: null };

        const auditCreatorClauses = buildCreatorClauses(user, 'user');
        auditQuery = auditCreatorClauses.length > 0 ? { $or: auditCreatorClauses } : { _id: null };
    }

    const [movements, auditLogs, missingRecords] = await Promise.all([
        ToolMovement.find(movementQuery).sort({ date: -1 }).limit(50).lean(),
        ToolAuditLog.find(auditQuery).sort({ dateTime: -1, createdAt: -1 }).limit(20).lean(),
        missingToolIds.length > 0
            ? MissingTool.find({ tool: { $in: missingToolIds } })
                .select('tool missingDate createdAt')
                .sort({ missingDate: -1, createdAt: -1 })
                .lean()
            : Promise.resolve([])
    ]);

    const auditHexIds = Array.from(
        new Set(
            auditLogs
                .flatMap(l => (Array.isArray(l.toolIds) ? l.toolIds : []))
                .map(v => String(v || '').trim())
                .filter(v => /^[0-9a-fA-F]{24}$/.test(v))
        )
    );
    const resolvedAuditToolIdMap = new Map();
    if (auditHexIds.length > 0) {
        const matchedAuditTools = await Tool.find({ _id: { $in: auditHexIds } })
            .select('_id toolId')
            .lean();
        matchedAuditTools.forEach(t => {
            if (t?._id && t?.toolId) {
                resolvedAuditToolIdMap.set(t._id.toString(), t.toolId);
            }
        });
    }

    const missingDateMap = new Map();
    missingRecords.forEach(rec => {
        const key = rec.tool ? rec.tool.toString() : null;
        if (key && !missingDateMap.has(key)) {
            missingDateMap.set(key, rec.missingDate || rec.createdAt);
        }
    });

    let totalTools = tools.length;
    let available = 0;
    let issued = 0;
    let underInspection = 0;
    let inspectionDue = 0;
    let expired = 0;
    let damagedRepair = 0;
    let scrap = scrapCount;
    let missing = 0;
    let inTransit = 0;
    let usable = 0;
    let unusable = 0;

    let under1Year = 0;
    let yr1To2 = 0;
    let yr2To3 = 0;
    let over3YrPendingInspection = 0;
    let extended1Yr = 0;
    let extended2Yr = 0;

    const alerts = [];

    tools.forEach(tool => {
        const st = norm(tool.status);
        const supplyDate = tool.manufactureDate || (tool.dateOfSupply ? new Date(tool.dateOfSupply) : null) || tool.createdAt;
        const toolAgeMs = supplyDate ? (now.getTime() - new Date(supplyDate).getTime()) : 0;
        const toolAgeYears = toolAgeMs / (365.25 * 24 * 60 * 60 * 1000);

        const isOver3Years = toolAgeYears >= 3;
        const isInspectionDue = st === 'inspection due' || (isOver3Years && (!tool.lifeExtensionYears || tool.lifeExtensionYears === 0) && st !== 'scrap');
        const isExpired = st === 'expired' || (tool.nextInspectionDueDate && new Date(tool.nextInspectionDueDate) < now && st !== 'scrap');

        // Prioritize explicit tool statuses so operational statuses (missing, moving, available, etc.) are always accurate
        if (st === 'missing') {
            missing++;
        } else if (st === 'moving' || st === 'in transit' || st === 'transit') {
            inTransit++;
        } else if (st === 'available') {
            available++;
        } else if (st === 'issued' || st === 'in use') {
            issued++;
        } else if (st === 'under inspection' || st === 'inspection' || st === 'maintenance') {
            underInspection++;
        } else if (st.includes('repair') || st.includes('damaged') || st === 'damaged/repair') {
            damagedRepair++;
        } else if (st === 'scrap' || st === 'scrapped') {
            scrap++;
        } else if (isInspectionDue) {
            inspectionDue++;
        } else if (isExpired) {
            expired++;
        } else {
            available++;
        }

        if (['available', 'issued', 'in use', 'in transit', 'transit', 'moving', 'under inspection'].includes(st)) {
            usable++;
        } else if (['damaged/repair', 'repair', 'damaged', 'scrap', 'scrapped', 'expired', 'unusable', 'missing'].includes(st) || isExpired) {
            unusable++;
        } else {
            usable++;
        }

        if (tool.lifeExtensionYears === 1) {
            extended1Yr++;
        } else if (tool.lifeExtensionYears === 2) {
            extended2Yr++;
        } else if (toolAgeYears < 1) {
            under1Year++;
        } else if (toolAgeYears < 2) {
            yr1To2++;
        } else if (toolAgeYears < 3) {
            yr2To3++;
        } else {
            over3YrPendingInspection++;
        }

        if (isInspectionDue && st !== 'missing' && st !== 'scrap') {
            const inspAlertDate = st === 'inspection due'
                ? (tool.updatedAt || tool.createdAt)
                : (supplyDate
                    ? new Date(new Date(supplyDate).getTime() + 3 * 365.25 * 24 * 60 * 60 * 1000)
                    : (tool.updatedAt || tool.createdAt));

            if (isWithinOneWeek(inspAlertDate)) {
                const alertDateObj = new Date(inspAlertDate);
                alerts.push({
                    id: `alert-insp-${tool._id}`,
                    type: 'Inspection Due',
                    severity: 'warning',
                    title: `Inspection Required (3+ Yrs)`,
                    message: `Tool ${tool.toolId || tool.description} has reached 3-year lifespan and requires manual inspection.`,
                    toolId: tool.toolId,
                    toolDbId: tool._id,
                    date: alertDateObj,
                    expiresAt: new Date(alertDateObj.getTime() + ONE_WEEK_MS)
                });
            }
        }
        if (isExpired && st !== 'missing' && st !== 'scrap') {
            const expAlertDate = (tool.nextInspectionDueDate && new Date(tool.nextInspectionDueDate) < now)
                ? new Date(tool.nextInspectionDueDate)
                : (tool.updatedAt || tool.createdAt);

            if (isWithinOneWeek(expAlertDate)) {
                const alertDateObj = new Date(expAlertDate);
                alerts.push({
                    id: `alert-exp-${tool._id}`,
                    type: 'Expired Tool',
                    severity: 'danger',
                    title: `Validity Expired`,
                    message: `Tool ${tool.toolId || tool.description} validity period has expired.`,
                    toolId: tool.toolId,
                    toolDbId: tool._id,
                    date: alertDateObj,
                    expiresAt: new Date(alertDateObj.getTime() + ONE_WEEK_MS)
                });
            }
        }
        if (st === 'missing') {
            const missAlertDate = missingDateMap.get(tool._id.toString()) || tool.updatedAt || tool.createdAt;
            if (isWithinOneWeek(missAlertDate)) {
                const alertDateObj = new Date(missAlertDate);
                const projName = tool.project?.name || tool.project?.projectCode || '';
                const storeName = tool.currentSite?.name || '';
                const contextStr = [projName, storeName].filter(Boolean).join(' - ');
                alerts.push({
                    id: `alert-miss-${tool._id}`,
                    type: 'Missing Tool',
                    severity: 'danger',
                    title: `Tool Reported Missing`,
                    message: `Tool ${tool.toolId || tool.description} is flagged as missing${contextStr ? ` (${contextStr})` : ''}.`,
                    toolId: tool.toolId,
                    toolDbId: tool._id,
                    project: tool.project,
                    store: tool.currentSite,
                    date: alertDateObj,
                    expiresAt: new Date(alertDateObj.getTime() + ONE_WEEK_MS)
                });
            }
        }
    });

    // 2. Process Movements
    let movementsIn = 0;
    let movementsOut = 0;
    let transfers = 0;
    let pendingInward = 0;

    movements.forEach(m => {
        if (m.movementType === 'Delivery') movementsOut++;
        else if (m.movementType === 'Return') movementsIn++;
        else transfers++;

        if (m.remarks && m.remarks.toLowerCase().includes('pending')) {
            pendingInward++;
        }
    });

    // 3. Process Location Hierarchy
    const divisionMap = {};
    const defaultDivisions = [
        'Buildings & Infrastructure',
        'Heavy Civil Infrastructure',
        'Power Transmission & Distribution',
        'Water & Effluent Treatment',
        'Transportation Infrastructure'
    ];

    defaultDivisions.forEach(divName => {
        divisionMap[divName] = {
            id: `div-${divName.replace(/[^a-zA-Z0-9]/g, '-')}`,
            name: divName,
            type: 'Division',
            totalTools: 0,
            available: 0,
            issued: 0,
            alertsCount: 0,
            projects: []
        };
    });

    allProjects.forEach(proj => {
        const divName = proj.division || 'Buildings & Infrastructure';
        if (!divisionMap[divName]) {
            divisionMap[divName] = {
                id: `div-${divName.replace(/[^a-zA-Z0-9]/g, '-')}`,
                name: divName,
                type: 'Division',
                totalTools: 0,
                available: 0,
                issued: 0,
                alertsCount: 0,
                projects: []
            };
        }

        const projStores = allStores.filter(s => s.project && (s.project._id || s.project).toString() === proj._id.toString());
        const storesList = projStores.map(st => {
            const storeTools = tools.filter(t => t.currentSite && (t.currentSite._id || t.currentSite).toString() === st._id.toString());
            const stAvailable = storeTools.filter(t => norm(t.status) === 'available').length;
            const stMoving = storeTools.filter(t => ['moving', 'in transit', 'transit'].includes(norm(t.status))).length;
            const stMissing = storeTools.filter(t => norm(t.status) === 'missing').length;
            const stIssued = storeTools.filter(t => ['issued', 'in use'].includes(norm(t.status))).length;
            const stAlerts = storeTools.filter(t => ['missing', 'inspection due', 'expired'].includes(norm(t.status))).length;

            return {
                id: st._id.toString(),
                name: st.name,
                type: st.type || 'Store',
                location: st.location,
                totalTools: storeTools.length,
                available: stAvailable,
                moving: stMoving,
                missing: stMissing,
                issued: stIssued,
                alertsCount: stAlerts
            };
        });

        const projTools = tools.filter(t => t.project && (t.project._id || t.project).toString() === proj._id.toString());
        const prAvailable = projTools.filter(t => norm(t.status) === 'available').length;
        const prMoving = projTools.filter(t => ['moving', 'in transit', 'transit'].includes(norm(t.status))).length;
        const prMissing = projTools.filter(t => norm(t.status) === 'missing').length;
        const prIssued = projTools.filter(t => ['issued', 'in use'].includes(norm(t.status))).length;
        const prAlerts = projTools.filter(t => ['missing', 'inspection due', 'expired'].includes(norm(t.status))).length;

        divisionMap[divName].projects.push({
            id: proj._id.toString(),
            name: proj.name,
            projectCode: proj.projectCode || 'P-CODE',
            type: 'Project',
            totalTools: projTools.length,
            available: prAvailable,
            moving: prMoving,
            missing: prMissing,
            issued: prIssued,
            alertsCount: prAlerts,
            stores: storesList
        });
    });

    Object.values(divisionMap).forEach(div => {
        let divTotal = 0;
        let divAvailable = 0;
        let divIssued = 0;
        let divAlerts = 0;

        div.projects.forEach(p => {
            divTotal += p.totalTools;
            divAvailable += p.available;
            divIssued += p.issued;
            divAlerts += p.alertsCount;
        });

        div.totalTools = divTotal;
        div.available = divAvailable;
        div.issued = divIssued;
        div.alertsCount = divAlerts;
    });

    const hierarchyTree = Object.values(divisionMap);

    // 4. Status Overview
    const statusDistribution = [
        { status: 'Available', count: available, color: '#10b981' },
        { status: 'Moving', count: inTransit, color: '#06b6d4' },
        { status: 'Missing', count: missing, color: '#dc2626' },
        { status: 'Issued', count: issued, color: '#3b82f6' },
        { status: 'Under Inspection', count: underInspection, color: '#8b5cf6' },
        { status: 'Inspection Due', count: inspectionDue, color: '#f59e0b' },
        { status: 'Expired', count: expired, color: '#ef4444' },
        { status: 'Repair', count: damagedRepair, color: '#f97316' },
        { status: 'Scrap', count: scrap, color: '#64748b' }
    ];

    // 5. Activity Feed
    const formatUser = (u) => {
        if (!u) return 'Store Manager';
        if (typeof u === 'string') return u;
        if (typeof u === 'object') return u.name || u.user_id || u.email || 'Store Manager';
        return String(u);
    };

    const stripInternalToolPrefix = (val) => {
        if (!val) return '';
        return String(val).replace(/(?:__TRASHED_|__RESTORE_TEMP_)[^_\s,]+_/g, '');
    };

    const activityFeed = [];

    movements.forEach(m => {
        activityFeed.push({
            id: `mov-${m._id}`,
            action: m.movementType === 'Delivery' ? 'Tool Issued' : m.movementType === 'Return' ? 'Tool Returned' : 'Tool Transferred',
            toolId: stripInternalToolPrefix(m.toolIdStr) || 'Tool',
            user: formatUser(m.user),
            details: stripInternalToolPrefix(`From: ${m.from} → To: ${m.to} (Ref: ${m.referenceNumber})`),
            date: m.date || m.createdAt,
            type: m.movementType
        });
    });

    auditLogs.forEach(log => {
        const resolvedToolIds = Array.isArray(log.toolIds)
            ? log.toolIds
                .map(id => {
                    const key = String(id || '').trim();
                    const rawId = resolvedAuditToolIdMap.get(key) || key;
                    return stripInternalToolPrefix(rawId);
                })
                .filter(Boolean)
            : [];
        const cleanSingleToolId = stripInternalToolPrefix(log.toolId);
        const toolLabel = cleanSingleToolId
            || (resolvedToolIds.length > 0
                ? (resolvedToolIds.length > 2 ? `${resolvedToolIds.slice(0, 2).join(', ')} +${resolvedToolIds.length - 2}` : resolvedToolIds.join(', '))
                : (log.affectedToolsCount ? `${log.affectedToolsCount} Tools` : 'System Tool'));
        activityFeed.push({
            id: `audit-${log._id}`,
            action: log.action || 'Tool Updated',
            toolId: toolLabel,
            user: formatUser(log.user),
            details: stripInternalToolPrefix(log.details || log.remarks || 'Tool parameters updated'),
            date: log.timestamp || log.dateTime || log.createdAt,
            type: 'Audit'
        });
    });

    activityFeed.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    // Prioritize critical alerts first: Missing tools (highest critical), then Expired, then Inspection Due
    const alertPriority = {
        'Missing Tool': 1,
        'Expired Tool': 2,
        'Inspection Due': 3
    };

    alerts.sort((a, b) => {
        const pA = alertPriority[a.type] || 99;
        const pB = alertPriority[b.type] || 99;
        if (pA !== pB) return pA - pB;
        return new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime();
    });

    // Filter alerts if status is explicitly requested
    let displayAlerts = alerts;
    if (status && status !== 'All') {
        const normStatus = norm(status);
        if (normStatus === 'missing') {
            displayAlerts = alerts.filter(a => a.type === 'Missing Tool');
        } else if (normStatus.includes('repair') || normStatus.includes('damaged')) {
            displayAlerts = [];
        } else if (normStatus === 'inspection due') {
            displayAlerts = alerts.filter(a => a.type === 'Inspection Due');
        } else if (normStatus === 'expired') {
            displayAlerts = alerts.filter(a => a.type === 'Expired Tool');
        } else if (normStatus === 'moving' || normStatus === 'in transit') {
            displayAlerts = [];
        }
    }

    // Ensure all critical alerts (e.g. Missing tools) are preserved and never truncated
    const missingAlertCount = displayAlerts.filter(a => a.type === 'Missing Tool').length;
    const alertLimit = Math.max(25, missingAlertCount + 15);

    const challanRecords = (challansList || []).map(c => {
        const num = String(c.challanNumber || '');
        const isScrap = Boolean(c.isScrapDC || c.challanType === 'Scrap' || /^SDC-/i.test(num));
        const isTransfer = Boolean(!isScrap && (c.challanType === 'Transfer' || c.isStoreTransfer || /^TC-/i.test(num)));
        const category = isScrap
            ? 'Scrap'
            : isTransfer
            ? 'Transfer'
            : c.challanType === 'Return'
            ? 'RC'
            : 'DC';

        return {
            id: c._id ? c._id.toString() : num,
            challanNumber: num,
            category,
            challanType: c.challanType || 'Delivery',
            status: c.status || 'Active',
            toolCount: Number(c.toolCount) || 0,
            date: c.createdAt || c.challanDate || new Date()
        };
    });

    const result = {
        summaryCards: {
            totalTools,
            available,
            issued,
            underInspection,
            inspectionDue,
            expired,
            damagedRepair,
            repair: damagedRepair,
            scrap,
            usable,
            unusable,
            missing,
            inTransit,
            moving: inTransit
        },
        hierarchyTree,
        statusDistribution,
        toolLifeAge: {
            under1Year,
            yr1To2,
            yr2To3,
            over3YrPendingInspection,
            extended1Yr,
            extended2Yr,
            totalExceeding3Yrs: over3YrPendingInspection + extended1Yr + extended2Yr
        },
        toolMovement: {
            movementsIn,
            movementsOut,
            transfers,
            pendingInward,
            currentlyInTransit: inTransit
        },
        alerts: displayAlerts.slice(0, alertLimit),
        recentActivity: activityFeed.slice(0, 15),
        challanRecords
    };

    // Store in memory cache
    dashboardCache.set(cacheKey, { timestamp: Date.now(), data: result });
    if (dashboardCache.size > 100) {
        const oldestKey = dashboardCache.keys().next().value;
        if (oldestKey) dashboardCache.delete(oldestKey);
    }

    return result;
};

export const extendToolLife = async (toolId, payload = {}, user = null) => {
    // Invalidate cached dashboard stats immediately on tool status modification
    invalidateDashboardCache();

    const { extensionYears = 1, remarks = '' } = payload;
    const inspectorName = user?.name || user?.username || user?.email || 'Inspector';

    let tool = null;
    if (mongoose.Types.ObjectId.isValid(toolId)) {
        tool = await Tool.findById(toolId);
    }
    if (!tool) {
        const query = { toolId: toolId };
        if (payload.projectId && mongoose.Types.ObjectId.isValid(payload.projectId)) {
            query.project = payload.projectId;
        }
        tool = await Tool.findOne(query);
    }
    if (!tool) {
        throw new Error('Tool not found');
    }

    if (user && user.role !== 'Admin') {
        const allowedStoreIds = extractIdStrings(user.stores || []);
        const allowedProjIds = extractIdStrings(user.projects || []);
        const toolStore = String(tool.currentSite?._id || tool.currentSite || tool.store?._id || tool.store || '');
        const toolProj = String(tool.project?._id || tool.project || '');
        const matchesStore = allowedStoreIds.length > 0 && toolStore && allowedStoreIds.includes(toolStore);
        const matchesProj = allowedProjIds.length > 0 && toolProj && allowedProjIds.includes(toolProj);
        if (!matchesStore && !matchesProj) {
            const err = new Error('Access denied: Tool is outside your assigned stores or projects.');
            err.statusCode = 403;
            throw err;
        }
    }

    const parsedExt = parseInt(extensionYears, 10);
    const extensionNum = Number.isFinite(parsedExt) ? Math.min(5, Math.max(1, parsedExt)) : 1;
    const currentDate = new Date();
    const nextDueDate = new Date(currentDate.getTime() + extensionNum * 365.25 * 24 * 60 * 60 * 1000);

    tool.lifeExtensionYears = (tool.lifeExtensionYears || 0) + extensionNum;
    tool.lastInspectionDate = currentDate;
    tool.nextInspectionDueDate = nextDueDate;
    tool.inspectionStatus = 'Passed';
    tool.extensionApprovedBy = inspectorName;
    tool.extensionApprovedAt = currentDate;
    tool.status = 'Available';
    if (remarks) {
        tool.remarks = `${tool.remarks || ''}\n[${currentDate.toISOString().split('T')[0]}] Extended +${extensionNum} yr by ${inspectorName}: ${remarks}`;
    }

    await tool.save();

    await ToolAuditLog.create({
        tool: tool._id,
        toolId: tool.toolId,
        action: `Life Extended (+${extensionNum} Yr)`,
        user: inspectorName,
        details: `Validity extended by ${extensionNum} year(s). Remarks: ${remarks}`
    });

    return tool;
};

export default {
    getDashboardStats,
    extendToolLife,
    invalidateDashboardCache
};
