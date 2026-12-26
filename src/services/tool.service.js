
import mongoose from 'mongoose';
import { Tool } from '../models/tool.model.js';
import { Store } from '../models/store.model.js';
import { Counter } from '../models/counter.model.js';
import ToolAuditLog from '../models/toolAuditLog.model.js';
import { ToolMovement } from '../models/toolMovement.model.js';
import { MissingTool } from '../models/missingTool.model.js';
import ToolIdGenerator from '../utils/tool-id.js';
import { getVendorAssignedScope } from '../utils/vendorScope.js';
import {
    buildOppositePartDescriptionRegex,
    classifyToolPart,
    dedupeCompatiblePool,
    extractToolStoreId,
    getOppositePartType,
    resolveToolPartInfo
} from '../utils/toolPart.util.js';
import ExcelJS from 'exceljs';
import {
    escapeRegex,
    extractIdStrings,
    safeObjectId,
    safeSortField,
    safeString,
    sanitizeSpreadsheetCell,
    stripDangerousKeys
} from '../utils/security.util.js';

/**
 * [SHARED], [WEB] & [APP] Tool Inventory Service
 * Core business logic and database queries for tool registry, search, status counts, lifecycle, and exports.
 * - [SHARED]: getToolsByStoreId, createToolInStore, updateToolById, deleteToolById, bulkDeleteTools,
 *             getDeletedTools, getScrappedTools, markToolsAsPrinted, unmarkToolsAsPrinted, restoreToolById,
 *             bulkRestoreTools, permanentDeleteToolById, bulkPermanentDeleteTools, getToolById,
 *             getToolFilterOptions, bulkEditTools, transferTools, bulkScrapTools, inspectTools.
 * - [WEB]: exportToolsByStoreId (Excel spreadsheet workbook generator).
 * - [APP]: getToolsByIds (Batch tool IDs lookup).
 */

// High-performance In-Memory Caches for store status counts and filter options
const statusCountsCache = new Map();
const filterOptionsCache = new Map();

// Strip internal soft-delete / restore collision prefixes before logging or displaying tool IDs
const cleanTrashPrefix = (id) => {
    if (!id) return '';
    return String(id).replace(/(?:__TRASHED_|__RESTORE_TEMP_)[^_\s,]+_/g, '');
};

export const invalidateStoreStatusCache = (storeId) => {
    if (!storeId) {
        statusCountsCache.clear();
        filterOptionsCache.clear();
        return;
    }
    const idStr = storeId.toString();
    statusCountsCache.delete(idStr);
    filterOptionsCache.delete(idStr);
};

// Non-blocking throttled background reconciliation
let lastReconcileTime = 0;
const RECONCILE_THROTTLE_MS = 15 * 60 * 1000; // 15 minutes throttle

const triggerBackgroundReconciliation = () => {
    const now = Date.now();
    if (now - lastReconcileTime < RECONCILE_THROTTLE_MS) return;
    lastReconcileTime = now;
    // Asynchronous non-blocking background task
    setImmediate(async () => {
        try {
            const { reconcileReturnedToolStatuses, reconcileOrphanedMovingToolStatuses } = await import('./challan.service.js');
            if (typeof reconcileReturnedToolStatuses === 'function') await reconcileReturnedToolStatuses();
            if (typeof reconcileOrphanedMovingToolStatuses === 'function') await reconcileOrphanedMovingToolStatuses();
        } catch (e) {
            // Silently ignore background reconciliation errors
        }
    });
};

const buildTokenCondition = (tok) => {
    const cleanTok = String(tok || '').trim();
    if (!cleanTok) return [];
    const escaped = cleanTok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const isNumeric = /^\d+$/.test(cleanTok);
    const lowerTok = cleanTok.toLowerCase();

    // Exact status keyword matching (Available, Moving, Missing, Repair, Scrap)
    if (['available', 'moving', 'missing', 'repair', 'scrap'].includes(lowerTok)) {
        return [{ status: { $regex: `^${escaped}$`, $options: 'i' } }];
    }

    // Print status keyword matching (Printed, Unprint, Unprinted, Not Printed)
    if (lowerTok === 'printed') {
        return [{ isPrinted: true }];
    } else if (['unprint', 'unprinted', 'not printed'].includes(lowerTok)) {
        return [{ isPrinted: { $ne: true } }];
    }

    // Expiry status keyword matching (Already Expired, Expired within 3 Months)
    if (lowerTok === 'expired' || lowerTok === 'already expired' || lowerTok === 'already_expired') {
        return [{ nextInspectionDueDate: { $lt: new Date() } }];
    } else if (['expiring soon', 'expiry soon', 'expiring', 'expires soon', 'soon', 'expired within 3 months', 'expiring within 3 months'].includes(lowerTok)) {
        const now = new Date();
        const threeMonthsAhead = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
        return [{ nextInspectionDueDate: { $gte: now, $lte: threeMonthsAhead } }];
    }

    const conds = [];

    // Exact match on toolId (case-insensitive)
    conds.push({ toolId: { $regex: `^${escaped}$`, $options: 'i' } });

    if (isNumeric) {
        const num = parseInt(cleanTok, 10);
        if (!isNaN(num)) {
            conds.push({ serialNumber: num });
        }
        // Suffix match on toolId (e.g. "0001" matches "SSSSOP0050825UE0001", "2759" matches "DSS01010T0526TPI2759")
        conds.push({ toolId: { $regex: `${escaped}$`, $options: 'i' } });
        // Exact match only for numeric toolCode (e.g. SAP material number "347470283")
        conds.push({ toolCode: { $regex: `^${escaped}$`, $options: 'i' } });
        // Match description with number
        conds.push({ description: { $regex: escaped, $options: 'i' } });
    } else {
        // Alphanumeric code or text description (single regex per field, no redundant evaluations)
        conds.push({ toolId: { $regex: escaped, $options: 'i' } });
        conds.push({ toolCode: { $regex: `^${escaped}`, $options: 'i' } });
        conds.push({ description: { $regex: escaped, $options: 'i' } });
        conds.push({ toolType: { $regex: escaped, $options: 'i' } });
        conds.push({ status: { $regex: escaped, $options: 'i' } });
    }

    return conds;
};

const applyAdvancedFilters = async (query, params) => {
    if (params.search && String(params.search).trim()) {
        if (!query.$and) query.$and = [];
        const rawSearch = String(params.search).trim();

        let tokens = [];
        if (rawSearch.includes(',') || rawSearch.includes('\n') || rawSearch.includes('|') || rawSearch.includes(';') || rawSearch.includes('\t')) {
            tokens = rawSearch.split(/[\n,|\t;]+/).map(t => t.trim()).filter(Boolean);
        } else {
            const spaceTokens = rawSearch.split(/\s+/).map(s => s.trim()).filter(Boolean);
            const looksLikeMultipleCodes = spaceTokens.length > 1 && spaceTokens.every(t => /^[A-Za-z0-9_-]+$/.test(t) && (/\d/.test(t) || t.length >= 4));
            if (looksLikeMultipleCodes) {
                tokens = spaceTokens;
            } else {
                tokens = [rawSearch];
            }
        }

        const uniqueTokens = [];
        const seenLower = new Set();
        for (const tok of tokens) {
            const lower = tok.toLowerCase();
            if (!seenLower.has(lower)) {
                seenLower.add(lower);
                uniqueTokens.push(tok);
            }
        }

        const tokenOrConditions = [];
        for (const tok of uniqueTokens) {
            tokenOrConditions.push(...buildTokenCondition(tok));
        }

        if (tokenOrConditions.length > 0) {
            query.$and.push({ $or: tokenOrConditions });
        }
    }

    if (params.category && params.category !== 'All' && String(params.category).trim()) {
        const escapedCat = String(params.category).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        query.toolType = { $regex: escapedCat, $options: 'i' };
    }

    if (params.status && params.status !== 'All' && String(params.status).trim()) {
        const strStatus = String(params.status).trim();
        if (strStatus.toLowerCase() === 'printed') {
            query.isPrinted = true;
        } else if (strStatus.toLowerCase() === 'not printed' || strStatus.toLowerCase() === 'unprinted' || strStatus.toLowerCase() === 'unprint') {
            query.isPrinted = { $ne: true };
        } else if (strStatus.toLowerCase() === 'moving' || strStatus.toLowerCase() === 'in transit') {
            query.status = { $in: ['Moving', 'In Transit'] };
        } else if (strStatus.toLowerCase() === 'repair' || strStatus.toLowerCase() === 'under repair' || strStatus.toLowerCase() === 'maintenance') {
            query.status = { $in: ['Repair', 'Under Repair', 'Damaged/Repair'] };
        } else {
            const escapedStat = strStatus.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            query.status = { $regex: escapedStat, $options: 'i' };
        }
    }

    const printVal = params.printStatus || params.isPrinted;
    if (printVal && printVal !== 'All' && String(printVal).trim()) {
        const strVal = String(printVal).trim().toLowerCase();
        if ('not printed'.startsWith(strVal) || 'unprinted'.startsWith(strVal) || strVal === 'unprint' || strVal === 'false' || strVal === 'no') {
            query.isPrinted = { $ne: true };
        } else if ('printed'.startsWith(strVal) || strVal === 'true' || strVal === 'yes') {
            query.isPrinted = true;
        } else {
            query._id = { $in: [] };
        }
    }

    // Expiry / Validity Status filter (Expired, Expiring Soon within 3 months, Valid)
    const expiryStatus = params.expiryStatus || params.expiryFilter || params.validityStatus;
    if (expiryStatus && expiryStatus !== 'All' && String(expiryStatus).trim() !== '') {
        const strVal = String(expiryStatus).trim().toLowerCase();
        const now = new Date();
        const threeMonthsAhead = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);

        if (strVal === 'expired' || strVal === 'already_expired' || strVal === 'already expired') {
            query.nextInspectionDueDate = { $lt: now };
        } else if (strVal === 'expiring_soon' || strVal === 'expiry_soon' || strVal === 'expiring' || strVal === 'soon' || strVal === 'expired_within_3_months' || strVal === 'expiring_within_3_months') {
            query.nextInspectionDueDate = { $gte: now, $lte: threeMonthsAhead };
        } else if (strVal === 'valid' || strVal === 'valid_tools') {
            query.nextInspectionDueDate = { $gt: threeMonthsAhead };
        } else if (strVal === 'all_valid' || strVal === 'not_expired') {
            query.nextInspectionDueDate = { $gte: now };
        }
    }

    // Timeframe / Date Range filter (startDate & endDate on createdAt)
    if (params.startDate || params.endDate) {
        const dateCond = {};
        if (params.startDate) {
            const start = new Date(params.startDate);
            if (!isNaN(start.getTime())) {
                start.setHours(0, 0, 0, 0);
                dateCond.$gte = start;
            }
        }
        if (params.endDate) {
            const end = new Date(params.endDate);
            if (!isNaN(end.getTime())) {
                end.setHours(23, 59, 59, 999);
                dateCond.$lte = end;
            }
        }
        if (Object.keys(dateCond).length > 0) {
            query.createdAt = dateCond;
        }
    }

    // Special handling for Validation / Validity / validityPeriod
    const validityVal = params.validityPeriod || params.validation || params.validity;
    if (validityVal && validityVal !== 'All' && String(validityVal).trim() !== '') {
        const strVal = String(validityVal).trim();
        const yearsMatch = strVal.match(/(\d+)/);
        if (!query.$and) query.$and = [];

        if (strVal.toLowerCase().includes('month')) {
            const num = yearsMatch ? parseInt(yearsMatch[1], 10) : 1;
            const regexMonthPattern = `(${num}\\s*month|${num}\\s*mo|\\b${num}\\s*months?\\b)`;
            query.$and.push({
                $or: [
                    { validityPeriod: { $regex: regexMonthPattern, $options: 'i' } },
                    { validation: { $regex: regexMonthPattern, $options: 'i' } },
                    { 'customFields.validation': { $regex: regexMonthPattern, $options: 'i' } },
                    { 'customFields.validityPeriod': { $regex: regexMonthPattern, $options: 'i' } }
                ]
            });
        } else if (yearsMatch) {
            const num = parseInt(yearsMatch[1], 10);
            const regexNumPattern = `(${num}\\s*year|${num}\\s*years|${num}\\s*yr|\\b${num}\\b)`;
            if (num === 1) {
                query.$and.push({
                    $or: [
                        { validityPeriod: { $regex: regexNumPattern, $options: 'i' } },
                        { validation: { $regex: regexNumPattern, $options: 'i' } },
                        { 'customFields.validation': { $regex: regexNumPattern, $options: 'i' } },
                        { 'customFields.validityPeriod': { $regex: regexNumPattern, $options: 'i' } },
                        {
                            $and: [
                                {
                                    $or: [
                                        { validityPeriod: { $in: [null, '', 'N/A', '-'] } },
                                        { validityPeriod: { $exists: false } }
                                    ]
                                },
                                {
                                    $or: [
                                        { purchaserName: { $regex: 'third party inspection', $options: 'i' } },
                                        { 'customFields.purchaserName': { $regex: 'third party inspection', $options: 'i' } }
                                    ]
                                }
                            ]
                        }
                    ]
                });
            } else if (num === 3) {
                query.$and.push({
                    $or: [
                        { validityPeriod: { $regex: regexNumPattern, $options: 'i' } },
                        { validation: { $regex: regexNumPattern, $options: 'i' } },
                        { 'customFields.validation': { $regex: regexNumPattern, $options: 'i' } },
                        { 'customFields.validityPeriod': { $regex: regexNumPattern, $options: 'i' } },
                        {
                            $and: [
                                {
                                    $or: [
                                        { validityPeriod: { $in: [null, '', 'N/A', '-'] } },
                                        { validityPeriod: { $exists: false } }
                                    ]
                                },
                                {
                                    $or: [
                                        { purchaserName: { $not: /third party inspection/i } },
                                        { purchaserName: { $exists: false } }
                                    ]
                                }
                            ]
                        }
                    ]
                });
            } else {
                query.$and.push({
                    $or: [
                        { validityPeriod: { $regex: regexNumPattern, $options: 'i' } },
                        { validation: { $regex: regexNumPattern, $options: 'i' } },
                        { 'customFields.validation': { $regex: regexNumPattern, $options: 'i' } },
                        { 'customFields.validityPeriod': { $regex: regexNumPattern, $options: 'i' } }
                    ]
                });
            }
        } else {
            const escapedVal = strVal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            query.$and.push({
                $or: [
                    { validityPeriod: { $regex: escapedVal, $options: 'i' } },
                    { validation: { $regex: escapedVal, $options: 'i' } },
                    { 'customFields.validation': { $regex: escapedVal, $options: 'i' } },
                    { 'customFields.validityPeriod': { $regex: escapedVal, $options: 'i' } }
                ]
            });
        }
    }

    const filterFields = [
        'description', 'toolId', 'toolCode', 'toolType', 'status', 'makeYear',
        'capacity', 'safeWorkingLoad', 'metalType', 'toolVariant',
        'dateOfSupply', 'purchaserName', 'purchaserContact',
        'supplierCode', 'jobCode', 'jobDescription', 'remarks', 'subcontractorName'
    ];

    // Project filter (validated ObjectId)
    const projectFilter = params.projectId || params.project;
    if (projectFilter && projectFilter !== 'All' && safeString(projectFilter) !== '') {
        const validProjId = safeObjectId(projectFilter);
        if (validProjId) {
            query.project = new mongoose.Types.ObjectId(validProjId);
        } else {
            query._id = { $in: [] };
        }
    }

    // Store filter (pushed to $and so existing scope $or is never overwritten)
    const storeFilter = params.selectedStoreId || params.storeFilter;
    if (storeFilter && storeFilter !== 'All' && storeFilter !== 'all' && safeString(storeFilter) !== '') {
        const validStoreId = safeObjectId(storeFilter);
        if (validStoreId) {
            const storeObj = new mongoose.Types.ObjectId(validStoreId);
            if (!query.$and) query.$and = [];
            query.$and.push({
                $or: [
                    { currentSite: storeObj },
                    { currentSite: validStoreId },
                    { store: storeObj },
                    { store: validStoreId }
                ]
            });
        } else {
            query._id = { $in: [] };
        }
    }

    if (params.currentSite && params.currentSite !== 'All' && String(params.currentSite).trim()) {
        const escapedSite = String(params.currentSite).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const matchingStores = await Store.find({
            $or: [
                { name: { $regex: escapedSite, $options: 'i' } },
                { location: { $regex: escapedSite, $options: 'i' } }
            ]
        }).select('_id').lean();
        const matchingStoreIds = matchingStores.map(s => s._id);
        if (!query.$and) query.$and = [];
        query.$and.push({
            $or: [
                ...(matchingStoreIds.length > 0 ? [
                    { currentSite: { $in: matchingStoreIds } },
                    { store: { $in: matchingStoreIds } }
                ] : []),
                { storeName: { $regex: escapedSite, $options: 'i' } }
            ]
        });
    }

    for (const field of filterFields) {
        if (field === 'status' && query.status) continue;
        const val = params[field];
        if (val && val !== 'All' && String(val).trim() !== '' && val !== undefined) {
            const escapedVal = String(val).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            if (!query.$and) query.$and = [];
            query.$and.push({
                $or: [
                    { [field]: { $regex: escapedVal, $options: 'i' } },
                    { [`customFields.${field}`]: { $regex: escapedVal, $options: 'i' } }
                ]
            });
        }
    }
};

export const resequenceProjectToolSerials = async (projectId, onProgress = null) => {
    if (!projectId) return;
    const projIdStr = projectId._id ? projectId._id.toString() : projectId.toString();
    const isObjId = mongoose.Types.ObjectId.isValid(projIdStr);

    const projectOrSiteFilter = {
        $or: [
            { project: projIdStr },
            ...(isObjId ? [{ project: new mongoose.Types.ObjectId(projIdStr) }] : []),
            { currentSite: projIdStr },
            ...(isObjId ? [{ currentSite: new mongoose.Types.ObjectId(projIdStr) }] : [])
        ]
    };

    // 1. Ensure any soft-deleted unprinted tools in DB have their toolId prefixed with __TRASHED_
    // so they do not collide with active tools during resequencing in unique index { project: 1, toolId: 1 }.
    const trashedUnprintedTools = await Tool.find({
        ...projectOrSiteFilter,
        isDeleted: true,
        isPrinted: { $ne: true },
        toolId: { $not: /^__TRASHED_/ }
    }).select('_id toolId').lean();

    if (trashedUnprintedTools.length > 0) {
        const trashOps = trashedUnprintedTools.map(t => ({
            updateOne: {
                filter: { _id: t._id },
                update: { $set: { toolId: `__TRASHED_${t._id}_${t.toolId || ''}` } }
            }
        }));
        await Tool.bulkWrite(trashOps);
    }

    // 2. Fetch all printed tools (active or scrapped) for this project.
    // Printed tools' serial numbers and toolId strings are physically printed and immutable.
    const printedTools = await Tool.find({
        ...projectOrSiteFilter,
        isPrinted: true
    }).select('serialNumber toolId').lean();

    const printedSerials = new Set(printedTools.map(t => t.serialNumber).filter(Boolean));
    const printedToolIds = new Set(printedTools.map(t => t.toolId).filter(id => id && !id.startsWith('__TEMP_')));

    // 3. Fetch active (non-deleted, non-scrapped) tools to resequence with lean() and select() for maximum speed
    const activeTools = await Tool.find({
        ...projectOrSiteFilter,
        isDeleted: { $ne: true },
        isScrapped: { $ne: true }
    })
    .select('_id isPrinted toolId serialNumber description metalType toolVariant capacity safeWorkingLoad dateOfSupply purchaserName project currentSite store createdAt')
    .sort({ createdAt: 1, _id: 1 })
    .lean();

    let currentSerial = 1;
    const updates = [];

    for (const tool of activeTools) {
        // Printed tools must NEVER have their serial number or Tool ID altered during re-sequencing,
        // unless their toolId was accidentally left stuck with a __TEMP_ prefix.
        if (tool.isPrinted && tool.toolId && !tool.toolId.startsWith('__TEMP_')) {
            continue;
        }

        // Find next available serial number not reserved by printed tools or existing printed tool IDs
        let newToolId = ToolIdGenerator.generateToolId(tool, currentSerial);
        while (printedSerials.has(currentSerial) || printedToolIds.has(newToolId)) {
            currentSerial++;
            newToolId = ToolIdGenerator.generateToolId(tool, currentSerial);
        }

        const newQrLink = ToolIdGenerator.generateQrLink(newToolId);

        if (tool.serialNumber !== currentSerial || tool.toolId !== newToolId) {
            updates.push({
                tool,
                newSerial: currentSerial,
                newToolId,
                newQrLink
            });
        }
        currentSerial++;
    }

    if (updates.length > 0) {
        const BATCH_SIZE = 500;
        const totalBatches = Math.ceil(updates.length / BATCH_SIZE);

        // Pass 1: Assign temporary toolId in bulk batches to avoid E11000 duplicate key collision on { project: 1, toolId: 1 }
        const tempOps = updates.map(({ tool }) => ({
            updateOne: {
                filter: { _id: tool._id },
                update: { $set: { toolId: `__TEMP_${tool._id}_${Date.now()}` } }
            }
        }));

        for (let b = 0; b < tempOps.length; b += BATCH_SIZE) {
            const chunk = tempOps.slice(b, b + BATCH_SIZE);
            await Tool.bulkWrite(chunk, { ordered: false });
            if (onProgress) {
                const processed = Math.min(b + chunk.length, tempOps.length);
                const batchNum = Math.floor(b / BATCH_SIZE) + 1;
                onProgress({
                    stage: 'preparing_ids',
                    message: `Preparing sequence updates (Batch ${batchNum}/${totalBatches}, ${processed}/${updates.length} tools)...`,
                    percentage: Math.round((processed / updates.length) * 45),
                    processedCount: processed,
                    totalCount: updates.length
                });
            }
        }

        // Pass 2: Assign final serial numbers, toolIds, and QR links in bulk batches
        const finalOps = updates.map(({ tool, newSerial, newToolId, newQrLink }) => ({
            updateOne: {
                filter: { _id: tool._id },
                update: {
                    $set: {
                        serialNumber: newSerial,
                        toolId: newToolId,
                        qrLink: newQrLink
                    }
                }
            }
        }));

        for (let b = 0; b < finalOps.length; b += BATCH_SIZE) {
            const chunk = finalOps.slice(b, b + BATCH_SIZE);
            await Tool.bulkWrite(chunk, { ordered: false });
            if (onProgress) {
                const processed = Math.min(b + chunk.length, finalOps.length);
                const batchNum = Math.floor(b / BATCH_SIZE) + 1;
                onProgress({
                    stage: 'updating_ids',
                    message: `Updating System IDs & Serial Numbers (Batch ${batchNum}/${totalBatches}, ${processed}/${updates.length} tools)...`,
                    percentage: 45 + Math.round((processed / updates.length) * 50),
                    processedCount: processed,
                    totalCount: updates.length
                });
            }
        }

        // Only printed tools can have foreign references in Challans, Movements, or Missing lists.
        // Unprinted tools are never dispatched on Challans, avoiding up to 18,000 redundant queries.
        const printedUpdates = updates.filter(
            ({ tool, newToolId }) => tool.isPrinted && tool.toolId && !tool.toolId.startsWith('__TEMP_') && tool.toolId !== newToolId
        );

        if (printedUpdates.length > 0) {
            await Promise.all(
                printedUpdates.map(({ tool, newToolId }) => syncToolIdReferences(tool._id, tool.toolId, newToolId))
            );
        }
    } else if (onProgress) {
        onProgress({
            stage: 'resequencing',
            message: 'All remaining tools are in valid sequence.',
            percentage: 95,
            processedCount: 0,
            totalCount: 0
        });
    }

    const projectScopeKey = ToolIdGenerator.getProjectScopeKey({ project: projIdStr });
    const counterId = `tool_serial_${projectScopeKey.replace(/[^A-Z0-9_-]/gi, '_')}`;
    await Counter.findByIdAndUpdate(counterId, { seq: currentSerial - 1 }, { upsert: true });

    if (onProgress) {
        onProgress({
            stage: 'completed',
            message: `Completed re-sequencing for ${updates.length} active tools.`,
            percentage: 100,
            processedCount: updates.length,
            totalCount: updates.length
        });
    }
};

const getToolsByStoreId = async (storeId, params = {}) => {
    const { page = 1, limit = 10, sortBy = 'serialNumber', sortOrder = 'asc' } = params;

    const isAll = !storeId || storeId === 'all';
    const isObjId = !isAll && mongoose.Types.ObjectId.isValid(storeId);
    const storeObjId = isObjId ? new mongoose.Types.ObjectId(storeId) : storeId;
    const storeKey = isAll ? 'all' : (storeId ? storeId.toString() : '');

    const query = {
        isDeleted: { $ne: true },
        isScrapped: { $ne: true }
    };

    if (!isAll) {
        query.$or = [
            { currentSite: storeObjId },
            ...(isObjId ? [{ currentSite: storeId.toString() }] : []),
            { store: storeObjId },
            ...(isObjId ? [{ store: storeId.toString() }] : [])
        ];
    } else if (params.userStores !== undefined || params.userProjects !== undefined) {
        const userStores = Array.isArray(params.userStores) ? params.userStores : [];
        const userProjects = Array.isArray(params.userProjects) ? params.userProjects : [];
        const scopeOr = [];
        if (userStores.length > 0) {
            const userStoreObjIds = userStores.map(s => mongoose.Types.ObjectId.isValid(s) ? new mongoose.Types.ObjectId(s) : s);
            scopeOr.push({ currentSite: { $in: userStoreObjIds } }, { store: { $in: userStoreObjIds } });
        }
        if (userProjects.length > 0) {
            const userProjObjIds = userProjects.map(p => mongoose.Types.ObjectId.isValid(p) ? new mongoose.Types.ObjectId(p) : p);
            scopeOr.push({ project: { $in: userProjObjIds } });
        }
        if (scopeOr.length > 0) {
            query.$or = scopeOr;
        } else {
            query._id = { $in: [] };
        }
    }

    if (params.assignedToolIds !== undefined) {
        const assignedIds = Array.isArray(params.assignedToolIds)
            ? params.assignedToolIds
            : String(params.assignedToolIds).split(',').map(s => s.trim()).filter(Boolean);
        const validAssignedIds = assignedIds.map(id => safeObjectId(id)).filter(Boolean);
        if (validAssignedIds.length > 0) {
            query._id = { $in: validAssignedIds.map(id => new mongoose.Types.ObjectId(id)) };
        } else {
            query._id = { $in: [] };
        }
    }

    await applyAdvancedFilters(query, params);

    // Non-blocking background reconciliation (never halts interactive search/refresh request)
    triggerBackgroundReconciliation();

    const validSort = safeSortField(sortBy, ['createdAt', 'toolId', 'serialNumber', 'description', 'status', 'toolCode', 'nextInspectionDueDate'], 'createdAt');
    const sort = {};
    if (validSort === 'toolId' || validSort === 'serialNumber') {
        sort.serialNumber = sortOrder === 'asc' ? 1 : -1;
        sort.toolId = sortOrder === 'asc' ? 1 : -1;
    } else {
        sort[validSort] = sortOrder === 'asc' ? 1 : -1;
    }

    // Fast lean response for multi-page Select All across filters
    if (params.onlyIds === 'true' || params.onlyIds === true || params.allIds === 'true' || params.allIds === true) {
        const leanTools = await Tool.find(query)
            .select('_id toolId toolCode description name status isPrinted category toolType serialNumber validityPeriod validation currentSite store project')
            .sort(sort)
            .lean();
        return {
            ids: leanTools.map(t => t._id.toString()),
            data: leanTools,
            total: leanTools.length
        };
    }

    const storeMatchFilter = {
        isDeleted: { $ne: true },
        isScrapped: { $ne: true }
    };

    if (!isAll) {
        storeMatchFilter.$or = [
            { currentSite: storeObjId },
            ...(isObjId ? [{ currentSite: storeId.toString() }] : []),
            { store: storeObjId },
            ...(isObjId ? [{ store: storeId.toString() }] : [])
        ];
    } else if (params.userStores !== undefined || params.userProjects !== undefined) {
        const userStores = Array.isArray(params.userStores) ? params.userStores : [];
        const userProjects = Array.isArray(params.userProjects) ? params.userProjects : [];
        const scopeOr = [];
        if (userStores.length > 0) {
            const userStoreObjIds = userStores.map(s => mongoose.Types.ObjectId.isValid(s) ? new mongoose.Types.ObjectId(s) : s);
            scopeOr.push({ currentSite: { $in: userStoreObjIds } }, { store: { $in: userStoreObjIds } });
        }
        if (userProjects.length > 0) {
            const userProjObjIds = userProjects.map(p => mongoose.Types.ObjectId.isValid(p) ? new mongoose.Types.ObjectId(p) : p);
            scopeOr.push({ project: { $in: userProjObjIds } });
        }
        if (scopeOr.length > 0) {
            storeMatchFilter.$or = scopeOr;
        } else {
            storeMatchFilter._id = { $in: [] };
        }
    }

    if (params.assignedToolIds !== undefined) {
        const assignedIds = Array.isArray(params.assignedToolIds)
            ? params.assignedToolIds
            : String(params.assignedToolIds).split(',').map(s => s.trim()).filter(Boolean);
        const validAssignedIds = assignedIds.map(id => safeObjectId(id)).filter(Boolean);
        if (validAssignedIds.length > 0) {
            storeMatchFilter._id = { $in: validAssignedIds.map(id => new mongoose.Types.ObjectId(id)) };
        } else {
            storeMatchFilter._id = { $in: [] };
        }
    }

    const projMatch = params.projectId || params.project;
    if (projMatch && projMatch !== 'All' && safeString(projMatch) !== '') {
        const validProjId = safeObjectId(projMatch);
        if (validProjId) {
            storeMatchFilter.project = new mongoose.Types.ObjectId(validProjId);
        } else {
            storeMatchFilter._id = { $in: [] };
        }
    }

    const storeMatch = params.selectedStoreId || params.storeFilter;
    if (isAll && storeMatch && storeMatch !== 'All' && storeMatch !== 'all' && safeString(storeMatch) !== '') {
        const validStoreId = safeObjectId(storeMatch);
        if (validStoreId) {
            const stObj = new mongoose.Types.ObjectId(validStoreId);
            if (!storeMatchFilter.$and) storeMatchFilter.$and = [];
            storeMatchFilter.$and.push({
                $or: [
                    { currentSite: stObj },
                    { currentSite: validStoreId },
                    { store: stObj },
                    { store: validStoreId }
                ]
            });
        } else {
            storeMatchFilter._id = { $in: [] };
        }
    }

    const skip = (page - 1) * limit;

    // Check if statusCounts can be served from in-memory cache or if search/filter is active
    const cachedStatus = statusCountsCache.get(storeKey);
    const hasSearchOrFilters = Boolean(
        (params.search && String(params.search).trim()) ||
        (params.category && params.category !== 'All') ||
        (params.status && params.status !== 'All') ||
        (params.printStatus && params.printStatus !== 'All') ||
        (params.expiryStatus && params.expiryStatus !== 'All') ||
        (params.expiryFilter && params.expiryFilter !== 'All') ||
        (params.projectId && params.projectId !== 'All') ||
        (params.project && params.project !== 'All') ||
        (params.selectedStoreId && params.selectedStoreId !== 'All') ||
        (params.storeFilter && params.storeFilter !== 'All') ||
        Boolean(params.startDate || params.endDate)
    );

    let statusCountsPromise;
    if (cachedStatus && (cachedStatus.expiresAt > Date.now() || hasSearchOrFilters)) {
        statusCountsPromise = Promise.resolve([cachedStatus.counts]);
    } else {
        const now = new Date();
        const threeMonthsAhead = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
        statusCountsPromise = Tool.aggregate([
            { $match: storeMatchFilter },
            {
                $group: {
                    _id: null,
                    all: { $sum: 1 },
                    available: { $sum: { $cond: [{ $eq: ['$status', 'Available'] }, 1, 0] } },
                    moving: { $sum: { $cond: [{ $in: ['$status', ['Moving', 'In Transit']] }, 1, 0] } },
                    repair: { $sum: { $cond: [{ $in: ['$status', ['Repair', 'Under Repair', 'Damaged/Repair']] }, 1, 0] } },
                    missing: { $sum: { $cond: [{ $eq: ['$status', 'Missing'] }, 1, 0] } },
                    printed: { $sum: { $cond: [{ $eq: ['$isPrinted', true] }, 1, 0] } },
                    unprinted: { $sum: { $cond: [{ $ne: ['$isPrinted', true] }, 1, 0] } },
                    expired: { $sum: { $cond: [{ $and: [{ $ne: ['$nextInspectionDueDate', null] }, { $lt: ['$nextInspectionDueDate', now] }] }, 1, 0] } },
                    expiringSoon: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $gte: ['$nextInspectionDueDate', now] },
                                        { $lte: ['$nextInspectionDueDate', threeMonthsAhead] }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    }
                }
            }
        ]).then(res => {
            if (res && res[0]) {
                const counts = {
                    all: res[0].all || 0,
                    available: res[0].available || 0,
                    moving: res[0].moving || 0,
                    repair: res[0].repair || 0,
                    missing: res[0].missing || 0,
                    printed: res[0].printed || 0,
                    unprinted: res[0].unprinted || 0,
                    expired: res[0].expired || 0,
                    expiringSoon: res[0].expiringSoon || 0
                };
                statusCountsCache.set(storeKey, { counts, expiresAt: Date.now() + 60 * 1000 });
                return [counts];
            }
            return res;
        });
    }

    const [data, total, statusAgg] = await Promise.all([
        Tool.find(query)
            .populate('project', 'name projectCode')
            .populate('currentSite', 'name location')
            .sort(sort)
            .skip(skip)
            .limit(parseInt(limit))
            .lean(),
        Tool.countDocuments(query),
        statusCountsPromise
    ]);

    const statusCounts = statusAgg && statusAgg[0] ? {
        all: statusAgg[0].all || 0,
        available: statusAgg[0].available || 0,
        moving: statusAgg[0].moving || 0,
        repair: statusAgg[0].repair || 0,
        missing: statusAgg[0].missing || 0,
        printed: statusAgg[0].printed || 0,
        unprinted: statusAgg[0].unprinted || 0,
        expired: statusAgg[0].expired || 0,
        expiringSoon: statusAgg[0].expiringSoon || 0
    } : { all: total, available: 0, moving: 0, repair: 0, missing: 0, printed: 0, unprinted: 0, expired: 0, expiringSoon: 0 };

    const normalizedData = (data || []).map(t => {
        if (t.validityPeriod) t.validityPeriod = normalizeValidityPeriod(t.validityPeriod);
        if (t.validation) t.validation = normalizeValidityPeriod(t.validation);
        if (t.customFields) {
            if (t.customFields.validation) t.customFields.validation = normalizeValidityPeriod(t.customFields.validation);
            if (t.customFields.validityPeriod) t.customFields.validityPeriod = normalizeValidityPeriod(t.customFields.validityPeriod);
        }
        return t;
    });

    return {
        data: normalizedData,
        total,
        statusCounts,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(total / limit)
    };
};

const TOOL_FIELD_ALIASES = {
    name: 'description',
    make: 'makeYear',
    safe_working_load: 'safeWorkingLoad',
    purchaser_name: 'purchaserName',
    supplier_code: 'supplierCode',
    date_of_supply: 'dateOfSupply',
    tool_type: 'toolType',
    metal_type: 'metalType',
    tool_varient: 'toolVariant',
    tool_variant: 'toolVariant',
    purchaser_contact: 'purchaserContact',
    job_code: 'jobCode',
    job_description: 'jobDescription',
    item_code: 'toolCode',
    itemCode: 'toolCode',
    validation: 'validityPeriod'
};

const processToolData = (toolData) => {
    const cleanInput = stripDangerousKeys(toolData, [
        'isDeleted', 'isScrapped', 'isDisposed', 'isPrinted',
        'deletedAt', 'deletedBy', 'scrappedAt', 'scrappedBy',
        'disposedAt', 'disposalChallanId', 'disposalChallanNumber',
        'inspectedBy', 'inspectedAt', 'extensionApprovedBy', 'extensionApprovedAt',
        'printedBy', 'printedAt'
    ]);
    const data = {};
    const customFields = {};
    const corePaths = Object.keys(Tool.schema.paths);

    for (const rawKey of Object.keys(cleanInput)) {
        const mappedKey = TOOL_FIELD_ALIASES[rawKey] || rawKey;
        if (corePaths.includes(mappedKey)) {
            if (data[mappedKey] === undefined || rawKey === mappedKey) {
                data[mappedKey] = cleanInput[rawKey];
            }
        } else {
            customFields[rawKey] = cleanInput[rawKey];
        }
    }

    data.customFields = { ...(cleanInput.customFields || {}), ...customFields };
    return data;
};

export const computeToolExpiryDate = (data) => {
    if (!data) return null;

    // 1. Resolve start date (validationStartDate -> dateOfSupply -> createdAt -> now)
    const rawDateStr = data.validationStartDate ||
        (data.customFields && typeof data.customFields.get === 'function' ? data.customFields.get('validationStartDate') : data.customFields?.validationStartDate) ||
        data.dateOfSupply ||
        (data.customFields && typeof data.customFields.get === 'function' ? data.customFields.get('dateOfSupply') : data.customFields?.dateOfSupply) ||
        data.createdAt;

    let startDate = null;
    if (rawDateStr) {
        if (rawDateStr instanceof Date && !isNaN(rawDateStr.getTime())) {
            startDate = new Date(rawDateStr);
        } else {
            const str = String(rawDateStr).trim();
            if (!isNaN(Number(str)) && Number(str) > 30000 && Number(str) < 100000 && !str.includes('/') && !str.includes('-')) {
                const excelEpoch = new Date(Date.UTC(1899, 11, 30));
                const dateObj = new Date(excelEpoch.getTime() + Number(str) * 86400000);
                if (!isNaN(dateObj.getTime())) {
                    startDate = dateObj;
                }
            } else {
                const dmy = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
                if (dmy) {
                    const p1 = parseInt(dmy[1], 10);
                    const p2 = parseInt(dmy[2], 10);
                    const y = parseInt(dmy[3], 10);
                    if (p1 > 12) {
                        startDate = new Date(y, p2 - 1, p1);
                    } else if (p2 > 12) {
                        startDate = new Date(y, p1 - 1, p2);
                    } else {
                        startDate = new Date(y, p2 - 1, p1);
                    }
                } else {
                    const parsed = new Date(str);
                    if (!isNaN(parsed.getTime())) {
                        startDate = parsed;
                    }
                }
            }
        }
    }
    if (!startDate || isNaN(startDate.getTime())) {
        startDate = new Date();
    }

    // 2. Resolve validity period (supports months, days, years, exact dates)
    let rawValidity = data.validityPeriod ||
        data.validation ||
        (data.customFields && typeof data.customFields.get === 'function' ? (data.customFields.get('validation') || data.customFields.get('validityPeriod')) : (data.customFields?.validation || data.customFields?.validityPeriod));
    if (typeof rawValidity === 'string') rawValidity = rawValidity.trim();

    if (rawValidity && rawValidity !== 'N/A' && rawValidity !== '-' && rawValidity !== '') {
        const strVal = String(rawValidity).trim();

        // 2a. Check if it's already an explicit date (e.g. DD/MM/YYYY or YYYY-MM-DD)
        const dmy = strVal.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
        if (dmy) {
            const p1 = parseInt(dmy[1], 10);
            const p2 = parseInt(dmy[2], 10);
            const y = parseInt(dmy[3], 10);
            const explicitDate = p1 > 12 ? new Date(y, p2 - 1, p1) : new Date(y, p1 - 1, p2);
            if (!isNaN(explicitDate.getTime())) return explicitDate;
        }

        const match = strVal.match(/(\d+)/);
        if (match) {
            const num = parseInt(match[1], 10);
            const lower = strVal.toLowerCase();
            const expiry = new Date(startDate);
            if (lower.includes('month') || lower.includes('mo')) {
                expiry.setMonth(expiry.getMonth() + num);
                return expiry;
            } else if (lower.includes('day')) {
                expiry.setDate(expiry.getDate() + num);
                return expiry;
            } else {
                expiry.setFullYear(expiry.getFullYear() + num);
                return expiry;
            }
        }
    }

    // Default fallback based on purchaser
    const purchaserStr = String(data.purchaserName || (data.customFields && typeof data.customFields.get === 'function' ? data.customFields.get('purchaserName') : data.customFields?.purchaserName) || '').trim().toLowerCase();
    const defaultYears = (purchaserStr === 'third party inspection' || purchaserStr.includes('third party inspection')) ? 1 : 3;
    const expiry = new Date(startDate);
    expiry.setFullYear(expiry.getFullYear() + defaultYears);
    return expiry;
};

const createToolInStore = async (toolData) => {
    const data = processToolData(toolData);
    if (!data.currentSite && toolData.storeId) data.currentSite = toolData.storeId;
    if (!data.store && data.currentSite) data.store = data.currentSite;
    if (!data.project && data.currentSite) {
        const store = await mongoose.model('Store').findById(data.currentSite);
        if (store && store.project) {
            data.project = store.project;
        }
    }

    // Automatic Validation Period Generation based on Purchaser Name
    const purchaserStr = (data.purchaserName || '').trim().toLowerCase();
    const rawValidity = (data.validityPeriod || '').trim();
    if (!rawValidity || rawValidity === '' || rawValidity === 'N/A' || rawValidity === '-') {
        if (purchaserStr === 'third party inspection' || purchaserStr.includes('third party inspection')) {
            data.validityPeriod = '1 Year';
        } else {
            data.validityPeriod = '3 Years';
        }
    }

    if (!data.nextInspectionDueDate) {
        data.nextInspectionDueDate = computeToolExpiryDate(data);
    }
    if (!data.toolId) {
        const projectScopeKey = ToolIdGenerator.getProjectScopeKey(data);
        const serialNum = await ToolIdGenerator.allocateSerial(projectScopeKey);
        data.toolId = ToolIdGenerator.generateToolId(data, serialNum);
        data.serialNumber = serialNum;
        data.qrLink = ToolIdGenerator.generateQrLink(data.toolId);
    }
    const tool = new Tool(data);
    await tool.save();
    invalidateStoreStatusCache(tool.currentSite);
    return tool;
};

export const normalizeValidityPeriod = (val) => {
    if (!val || typeof val !== 'string') return val;
    const str = val.trim();
    if (!str || str === 'N/A' || str === '-') return str;

    const monthMatch = str.match(/^(\d+)\s*months?$/i);
    if (monthMatch) {
        const months = parseInt(monthMatch[1], 10);
        if (months >= 12 && months % 12 === 0) {
            const y = months / 12;
            return `${y} ${y === 1 ? 'Year' : 'Years'}`;
        }
        return `${months} ${months === 1 ? 'Month' : 'Months'}`;
    }

    const yearMatch = str.match(/^(\d+)\s*years?$/i);
    if (yearMatch) {
        const y = parseInt(yearMatch[1], 10);
        return `${y} ${y === 1 ? 'Year' : 'Years'}`;
    }

    return str;
};

const addValidityPeriods = (existingVal, newVal) => {
    if (newVal !== undefined && newVal !== null && String(newVal).trim() !== '') {
        return normalizeValidityPeriod(String(newVal).trim());
    }
    return normalizeValidityPeriod(existingVal);
};

export const syncToolIdReferences = async (toolObjectId, oldToolId, newToolId) => {
    if (!oldToolId || !newToolId || oldToolId === newToolId) return;

    try {
        const { Challan } = await import('../models/challan.model.js');
        const { ToolMovement } = await import('../models/toolMovement.model.js');
        const { MissingTool } = await import('../models/missingTool.model.js');
        const { default: ToolAuditLog } = await import('../models/toolAuditLog.model.js');

        const objId = mongoose.Types.ObjectId.isValid(toolObjectId) 
            ? new mongoose.Types.ObjectId(toolObjectId.toString())
            : toolObjectId;
        const idStr = toolObjectId.toString();

        // 1. Update Challan items (target strictly by unique tool ObjectId)
        await Challan.updateMany(
            {
                $or: [
                    { 'items.tool': objId },
                    { 'items.tool': idStr }
                ]
            },
            {
                $set: { 'items.$[elem].toolId': newToolId }
            },
            {
                arrayFilters: [
                    {
                        $or: [
                            { 'elem.tool': objId },
                            { 'elem.tool': idStr }
                        ]
                    }
                ]
            }
        );

        // 2. Update ToolMovement records (target strictly by unique tool ObjectId)
        await ToolMovement.updateMany(
            {
                $or: [
                    { tool: objId },
                    { tool: idStr }
                ]
            },
            {
                $set: { toolIdStr: newToolId }
            }
        );

        // 3. Update MissingTool records (target strictly by unique tool ObjectId)
        await MissingTool.updateMany(
            {
                $or: [
                    { tool: objId },
                    { tool: idStr }
                ]
            },
            {
                $set: { toolIdStr: newToolId }
            }
        );

        // 4. Update ToolAuditLog snapshots (target strictly by unique tool ObjectId)
        await ToolAuditLog.updateMany(
            {
                $or: [
                    { 'snapshots._id': objId },
                    { 'snapshots._id': idStr }
                ]
            },
            {
                $set: { 'snapshots.$[elem].toolId': newToolId }
            },
            {
                arrayFilters: [
                    {
                        $or: [
                            { 'elem._id': objId },
                            { 'elem._id': idStr }
                        ]
                    }
                ]
            }
        );
    } catch (error) {
        console.error(`[syncToolIdReferences] Error syncing toolId references for tool ${toolObjectId}:`, error);
    }
};

const updateToolById = async (id, toolData) => {
    let query;
    if (mongoose.Types.ObjectId.isValid(id)) {
        query = { _id: id };
    } else {
        query = { toolId: id };
        if (toolData && toolData.project && mongoose.Types.ObjectId.isValid(toolData.project)) {
            query.project = toolData.project;
        }
    }
    const existingTool = await Tool.findOne(query);
    if (!existingTool) throw new Error('Tool not found');

    const data = processToolData(toolData);
    if (toolData.validityPeriod !== undefined || toolData.validation !== undefined) {
        const cleanVal = normalizeValidityPeriod(String(toolData.validityPeriod !== undefined ? toolData.validityPeriod : toolData.validation).trim());
        data.validityPeriod = cleanVal;
        data.validation = cleanVal;
        if (!data.customFields) data.customFields = {};
        data.customFields.validation = cleanVal;
        data.customFields.validityPeriod = cleanVal;
    }

    // Merge existing tool record with new data to check if toolId prefix or full toolId changes
    const existingObj = existingTool.toObject();
    const mergedCustomFields = {
        ...(existingObj.customFields || {}),
        ...(data.customFields || {})
    };
    const mergedToolData = {
        ...existingObj,
        ...data,
        customFields: mergedCustomFields
    };

    // Only recalculate toolId if prefix-defining fields were modified and tool is not already printed
    const PREFIX_FIELDS = [
        'description',
        'metalType',
        'toolVariant',
        'capacity',
        'safeWorkingLoad',
        'dateOfSupply',
        'purchaserName'
    ];
    const isPrefixAffected = PREFIX_FIELDS.some(
        (field) => toolData[field] !== undefined && toolData[field] !== null && String(toolData[field]).trim() !== ''
    );

    let serialNum = existingTool.serialNumber;
    if (!serialNum || isNaN(serialNum)) {
        const match = (existingTool.toolId || '').match(/\d+$/);
        serialNum = match ? parseInt(match[0], 10) : 1;
    }

    const oldToolId = existingTool.toolId;
    let newToolId = oldToolId;
    let newQrLink = existingTool.qrLink || ToolIdGenerator.generateQrLink(oldToolId);

    if (!existingTool.isPrinted && isPrefixAffected) {
        const candidateToolId = ToolIdGenerator.generateToolId(mergedToolData, serialNum);
        if (candidateToolId !== oldToolId) {
            const conflict = await Tool.findOne({
                _id: { $ne: existingTool._id },
                project: mergedToolData.project || existingTool.project,
                toolId: candidateToolId
            }).select('_id').lean();

            if (!conflict) {
                newToolId = candidateToolId;
                newQrLink = ToolIdGenerator.generateQrLink(candidateToolId);
            } else {
                console.warn(`[UpdateTool] Collision detected for Tool ID ${candidateToolId}. Retaining existing ID ${oldToolId}.`);
            }
        }
    }

    data.toolId = newToolId;
    data.serialNumber = serialNum;
    data.qrLink = newQrLink;

    if (toolData.description !== undefined || !existingTool.assemblyFamily) {
        const partInfo = classifyToolPart(mergedToolData.description);
        data.partType = partInfo.partType;
        data.assemblyFamily = partInfo.assemblyFamily;
    }

    if (toolData.validityPeriod !== undefined || toolData.dateOfSupply !== undefined || toolData.validationStartDate !== undefined || !existingTool.nextInspectionDueDate) {
        data.nextInspectionDueDate = computeToolExpiryDate(mergedToolData);
    }

    const tool = await Tool.findByIdAndUpdate(existingTool._id, data, { new: true, runValidators: true });
    if (!tool) throw new Error('Tool not found');

    if (oldToolId && oldToolId !== newToolId) {
        await syncToolIdReferences(tool._id, oldToolId, newToolId);
    }

    invalidateStoreStatusCache(tool.currentSite);
    return tool;
};


const deleteToolById = async (id, user = {}) => {
    const tool = await Tool.findById(id);
    if (!tool) throw new Error('Tool not found');

    if (tool.isDeleted || tool.isScrapped) {
        return tool; // Already soft deleted or scrapped
    }

    if (user && user.role !== 'Admin') {
        throw new Error('Access denied. Only Admins can delete tools.');
    }

    if (tool.isPrinted) {
        throw new Error('Printed tools cannot be deleted. Only unprinted tools can be moved to Trash.');
    }
    const toolStatus = (tool.status || '').trim().toLowerCase();
    if (toolStatus !== 'available' && toolStatus !== 'missing') {
        throw new Error(`Cannot delete tool with status "${tool.status}". Only Available and Missing tools can be deleted.`);
    }

    const userInfo = {
        _id: user?._id || null,
        name: user?.name || user?.username || 'Admin User',
        email: user?.email || 'admin@landt.com'
    };

    if (!tool.originalSerialNumber) {
        tool.originalSerialNumber = tool.serialNumber;
    }

    // UNPRINTED TOOL -> Soft Delete to Trash
    const displayToolId = cleanTrashPrefix(tool.toolId) || tool._id.toString();
    tool.isDeleted = true;
    tool.isScrapped = false;
    tool.status = 'Deleted';
    tool.deletedAt = new Date();
    tool.deletedBy = userInfo;
    if (tool.toolId && !tool.toolId.startsWith('__TRASHED_')) {
        tool.toolId = `__TRASHED_${tool._id}_${tool.toolId}`;
    }
    await tool.save();

    const auditLog = new ToolAuditLog({
        user: userInfo,
        dateTime: new Date(),
        action: 'Delete Unprinted Tool',
        store: tool.currentSite || tool.store,
        affectedToolsCount: 1,
        toolIds: [displayToolId],
        remarks: `Soft deleted unprinted tool ${displayToolId} to Trash`
    });
    await auditLog.save();

    invalidateStoreStatusCache(tool.currentSite || tool.store);
    invalidateStoreStatusCache();
    import('./dashboard.service.js').then((m) => m.invalidateDashboardCache?.()).catch(() => {});
    return tool;
};

const bulkDeleteTools = async ({ toolIds, storeId, user }) => {
    if (!Array.isArray(toolIds) || toolIds.length === 0) {
        throw new Error('Specific tool IDs must be selected for bulk delete');
    }

    if (user && user.role !== 'Admin') {
        throw new Error('Access denied. Only Admins can delete tools.');
    }

    let query = {
        _id: { $in: toolIds },
        isDeleted: { $ne: true },
        isScrapped: { $ne: true }
    };

    if (storeId && storeId !== 'all') {
        query.$or = [
            { currentSite: storeId },
            { store: storeId }
        ];
    }

    const toolsToDelete = await Tool.find(query);
    if (!toolsToDelete || toolsToDelete.length === 0) {
        return { count: 0, message: 'No active tools found to delete' };
    }

    // Strictly disallow deleting printed tools
    const printedTools = toolsToDelete.filter(t => t.isPrinted);
    if (printedTools.length > 0) {
        throw new Error(`Cannot delete: ${printedTools.length} selected tool(s) are printed. Only unprinted tools can be moved to Trash.`);
    }
    const nonDeletableTools = toolsToDelete.filter(tool => {
        const s = (tool.status || '').trim().toLowerCase();
        return s !== 'available' && s !== 'missing';
    });

    if (nonDeletableTools.length > 0) {
        const nonDeletableNames = nonDeletableTools.map(t => `${t.toolId || t._id} (${t.status})`).join(', ');
        throw new Error(`Cannot delete tool(s) that are moving or not in Available/Missing status: ${nonDeletableNames}. Only Available and Missing tools can be deleted.`);
    }

    const userInfo = {
        _id: user?._id || null,
        name: user?.name || user?.username || 'Admin User',
        email: user?.email || 'admin@landt.com'
    };

    const affectedProjectIds = new Set();
    const targetToolIds = [];

    const deleteOps = [];
    for (const tool of toolsToDelete) {
        targetToolIds.push(cleanTrashPrefix(tool.toolId) || tool._id.toString());
        const originalSerial = tool.originalSerialNumber || tool.serialNumber;

        // Soft delete unprinted tool to Trash - WILL resequence
        const trashedId = (tool.toolId && !tool.toolId.startsWith('__TRASHED_'))
            ? `__TRASHED_${tool._id}_${tool.toolId}`
            : tool.toolId;

        deleteOps.push({
            updateOne: {
                filter: { _id: tool._id },
                update: {
                    $set: {
                        originalSerialNumber: originalSerial,
                        isDeleted: true,
                        isScrapped: false,
                        status: 'Deleted',
                        deletedAt: new Date(),
                        deletedBy: userInfo,
                        toolId: trashedId
                    }
                }
            }
        });

        if (tool.project) affectedProjectIds.add(tool.project.toString());
        else if (tool.currentSite) affectedProjectIds.add(tool.currentSite.toString());
    }

    const BATCH_SIZE = 500;
    if (deleteOps.length > 0) {
        for (let i = 0; i < deleteOps.length; i += BATCH_SIZE) {
            const chunk = deleteOps.slice(i, i + BATCH_SIZE);
            await Tool.bulkWrite(chunk, { ordered: false });
        }
    }

    const auditLog = new ToolAuditLog({
        user: userInfo,
        dateTime: new Date(),
        action: 'Bulk Delete Unprinted Tools',
        store: storeId || undefined,
        affectedToolsCount: toolsToDelete.length,
        toolIds: targetToolIds.slice(0, 500),
        remarks: `Bulk deleted ${toolsToDelete.length} unprinted tools to Trash`
    });
    await auditLog.save();

    if (storeId) {
        invalidateStoreStatusCache(storeId);
    filterOptionsCache.clear();
    }
    invalidateStoreStatusCache();
    return { count: toolsToDelete.length, auditLogId: auditLog._id };
};

const getDeletedTools = async (params = {}, user = null) => {
    const { page = 1, limit = 10, search = '', storeId, projectId, sortBy = 'deletedAt', sortOrder = 'desc' } = params;
    const query = { isDeleted: true, isScrapped: { $ne: true } };

    const scopeFilter = buildUserStoreFilter(user);
    if (Object.keys(scopeFilter).length > 0) {
        query.$and = [scopeFilter];
    }

    if (storeId && storeId !== 'All' && mongoose.Types.ObjectId.isValid(storeId)) {
        const storeOr = { $or: [{ currentSite: storeId }, { store: storeId }] };
        if (!query.$and) query.$and = [];
        query.$and.push(storeOr);
    } else if (projectId && projectId !== 'All' && mongoose.Types.ObjectId.isValid(projectId)) {
        query.project = projectId;
    }

    const safeSearch = escapeRegex(safeString(search, ''));
    if (safeSearch) {
        if (!query.$and) query.$and = [];
        query.$and.push({
            $or: [
                { description: { $regex: safeSearch, $options: 'i' } },
                { toolId: { $regex: safeSearch, $options: 'i' } },
                { toolCode: { $regex: safeSearch, $options: 'i' } }
            ]
        });
    }

    const validSort = safeSortField(sortBy, ['deletedAt', 'toolId', 'description', 'createdAt'], 'deletedAt');
    const sort = { [validSort]: sortOrder === 'asc' ? 1 : -1 };

    // Fast lean ID-only path for multi-page Select All in Trash
    if (params.onlyIds === 'true' || params.onlyIds === true || params.allIds === 'true' || params.allIds === true) {
        const leanTools = await Tool.find(query)
            .select('_id toolId')
            .sort(sort)
            .lean();
        return {
            ids: leanTools.map(t => t._id.toString()),
            data: leanTools,
            total: leanTools.length
        };
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 10));
    const skip = (pageNum - 1) * limitNum;

    const [data, total] = await Promise.all([
        Tool.find(query)
            .populate('project', 'name projectCode')
            .populate('currentSite', 'name location')
            .sort(sort)
            .skip(skip)
            .limit(limitNum),
        Tool.countDocuments(query)
    ]);

    return {
        data,
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum)
    };
};

const buildUserStoreFilter = (user) => {
    if (!user) return { _id: { $in: [] } };
    if (user.role === 'Admin') return {};
    const storeIds = extractIdStrings(user.stores || []);
    const projectIds = extractIdStrings(user.projects || []);
    const scopeOr = [];
    if (storeIds.length > 0) {
        scopeOr.push({ currentSite: { $in: storeIds } }, { store: { $in: storeIds } });
    }
    if (projectIds.length > 0) {
        scopeOr.push({ project: { $in: projectIds } });
    }
    return scopeOr.length > 0 ? { $or: scopeOr } : { _id: { $in: [] } };
};

const bulkScrapTools = async ({ toolIds, reason = '', user }) => {
    if (!Array.isArray(toolIds) || toolIds.length === 0) {
        throw new Error('Please select at least one tool to scrap');
    }

    const storeFilter = buildUserStoreFilter(user);
    const tools = await Tool.find({ _id: { $in: toolIds }, ...storeFilter });
    if (!tools || tools.length === 0) {
        throw new Error('No tools found for the selected IDs');
    }

    // Validation 1: All tools must be printed before moving to Scrap
    const unprinted = tools.filter(t => !t.isPrinted);
    if (unprinted.length > 0) {
        const labels = unprinted.map(t => t.toolId || t._id).join(', ');
        throw new Error(`Tool(s) [${labels}] must be marked as Printed before moving to Scrap`);
    }

    // Validation 2: Cannot scrap tools that are already scrapped or disposed
    const alreadyScrapped = tools.filter(t => t.isScrapped || t.isDisposed);
    if (alreadyScrapped.length > 0) {
        const labels = alreadyScrapped.map(t => t.toolId || t._id).join(', ');
        throw new Error(`Tool(s) [${labels}] are already marked as Scrapped or Disposed`);
    }

    // Validation 3: Cannot scrap tools that are currently Moving
    const movingTools = tools.filter(t => ['moving', 'in transit', 'transit'].includes((t.status || '').toLowerCase()));
    if (movingTools.length > 0) {
        const labels = movingTools.map(t => t.toolId || t._id).join(', ');
        throw new Error(`Cannot scrap tool(s) [${labels}] because they are currently in transit / moving`);
    }

    // Validation 4: Cannot scrap tools that are currently under Repair without inspection
    const repairTools = tools.filter(t => (t.status || '').toLowerCase() === 'repair');
    if (repairTools.length > 0) {
        const labels = repairTools.map(t => t.toolId || t._id).join(', ');
        throw new Error(`Tool(s) [${labels}] are currently under Repair. To move a tool under repair to scrap, complete the inspection workflow.`);
    }

    const userInfo = {
        _id: user?._id || null,
        name: user?.name || user?.username || 'System User',
        email: user?.email || 'system@landt.com'
    };

    const targetToolIds = [];
    const now = new Date();

    for (const tool of tools) {
        targetToolIds.push(tool.toolId || tool._id.toString());
        tool.status = 'Scrapped';
        tool.isScrapped = true;
        tool.isDisposed = false;
        tool.scrappedAt = now;
        tool.scrappedBy = userInfo;
        tool.scrapReason = reason || 'Marked as Scrap';
        // Project and store associations remain untouched
        await tool.save();
    }

    const auditLog = new ToolAuditLog({
        user: userInfo,
        dateTime: now,
        action: 'Move Tools to Scrap',
        store: tools[0]?.currentSite || tools[0]?.store,
        affectedToolsCount: tools.length,
        toolIds: targetToolIds,
        remarks: reason ? `Moved ${tools.length} tool(s) to Scrap: ${reason}` : `Moved ${tools.length} tool(s) to Scrap`
    });
    await auditLog.save();

    return {
        count: tools.length,
        message: `${tools.length} tool(s) moved to Scrap successfully`
    };
};

const getScrappedTools = async (params = {}, user = null) => {
    const { page = 1, limit = 10, search = '', storeId, projectId, disposalStatus = 'all', sortBy = 'scrappedAt', sortOrder = 'desc' } = params;
    const baseFilter = { isScrapped: true, isDeleted: { $ne: true } };

    const scopeFilter = buildUserStoreFilter(user);
    if (Object.keys(scopeFilter).length > 0) {
        baseFilter.$and = [scopeFilter];
    }

    if (storeId && storeId !== 'All' && mongoose.Types.ObjectId.isValid(storeId)) {
        if (!baseFilter.$and) baseFilter.$and = [];
        baseFilter.$and.push({ $or: [{ currentSite: storeId }, { store: storeId }] });
    } else if (projectId && projectId !== 'All' && mongoose.Types.ObjectId.isValid(projectId)) {
        baseFilter.project = projectId;
    }

    const safeSearch = escapeRegex(safeString(search, ''));
    if (safeSearch) {
        if (!baseFilter.$and) baseFilter.$and = [];
        baseFilter.$and.push({
            $or: [
                { description: { $regex: safeSearch, $options: 'i' } },
                { toolId: { $regex: safeSearch, $options: 'i' } },
                { toolCode: { $regex: safeSearch, $options: 'i' } }
            ]
        });
    }

    const query = { ...baseFilter };
    if (disposalStatus === 'pending') {
        query.isDisposed = { $ne: true };
    } else if (disposalStatus === 'disposed') {
        query.isDisposed = true;
    } // if 'all', match both pending and disposed

    const validSort = safeSortField(sortBy, ['scrappedAt', 'toolId', 'description', 'createdAt'], 'scrappedAt');
    const sort = { [validSort]: sortOrder === 'asc' ? 1 : -1 };
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 10));
    const skip = (pageNum - 1) * limitNum;

    const [data, total, pendingCount, disposedCount, allCount] = await Promise.all([
        Tool.find(query)
            .populate('project', 'name projectCode')
            .populate('currentSite', 'name location')
            .populate('scrapDealer', 'name code vendorCode contactPerson')
            .populate('disposalChallanId', 'challanNumber challanDate')
            .sort(sort)
            .skip(skip)
            .limit(limitNum),
        Tool.countDocuments(query),
        Tool.countDocuments({ ...baseFilter, isDisposed: { $ne: true } }),
        Tool.countDocuments({ ...baseFilter, isDisposed: true }),
        Tool.countDocuments(baseFilter)
    ]);

    return {
        data,
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(total / limit),
        counts: {
            pending: pendingCount,
            disposed: disposedCount,
            all: allCount
        }
    };
};

const updateToolsPrintStatus = async ({ toolIds, user, isPrinted, action, buildRemarks }) => {
    if (!Array.isArray(toolIds) || toolIds.length === 0) {
        throw new Error(`Specific tool IDs must be selected to ${isPrinted ? 'mark' : 'unmark'} as printed`);
    }

    const userInfo = {
        _id: user?._id || null,
        name: user?.name || user?.username || 'System User',
        email: user?.email || 'system@landt.com'
    };

    const storeFilter = buildUserStoreFilter(user);
    const matchedTools = await Tool.find({ _id: { $in: toolIds }, ...storeFilter })
        .select('_id toolId currentSite store')
        .lean();

    const resolvedToolIds = matchedTools
        .map(t => t.toolId || String(t._id))
        .filter(Boolean);
    const affectedStoreIds = Array.from(
        new Set(matchedTools.map(t => String(t.currentSite || t.store || '')).filter(Boolean))
    );

    const updateFields = isPrinted
        ? { isPrinted: true, printedAt: new Date(), printedBy: userInfo }
        : { isPrinted: false, printedAt: null, printedBy: null };

    const result = await Tool.updateMany(
        { _id: { $in: toolIds }, ...storeFilter },
        { $set: updateFields }
    );

    const auditLog = new ToolAuditLog({
        user: userInfo,
        dateTime: new Date(),
        action,
        store: affectedStoreIds[0] || undefined,
        affectedToolsCount: result.modifiedCount,
        toolIds: resolvedToolIds.slice(0, 500),
        remarks: buildRemarks(result.modifiedCount)
    });
    await auditLog.save();

    affectedStoreIds.forEach(sId => invalidateStoreStatusCache(sId));
    invalidateStoreStatusCache();
    import('./dashboard.service.js').then((m) => m.invalidateDashboardCache?.()).catch(() => {});

    return { count: result.modifiedCount };
};

const markToolsAsPrinted = async ({ toolIds, user }) =>
    updateToolsPrintStatus({
        toolIds,
        user,
        isPrinted: true,
        action: 'Mark Tools Printed',
        buildRemarks: (count) => `Marked ${count} tools as Printed`
    });

const unmarkToolsAsPrinted = async ({ toolIds, user }) =>
    updateToolsPrintStatus({
        toolIds,
        user,
        isPrinted: false,
        action: 'Unmark Tools Printed',
        buildRemarks: (count) => `Unmarked ${count} tools as Printed (reverted to Not Printed)`
    });

const restoreToolById = async (id, user = {}) => {
    const scopeFilter = buildUserStoreFilter(user);
    const tool = await Tool.findOne({ _id: id, ...scopeFilter });
    if (!tool) throw new Error('Tool not found or outside your assigned stores');

    if (tool.isDisposed) {
        throw new Error('Cannot restore tool that has already been disposed via a Delivery Challan');
    }

    if (!tool.isDeleted && !tool.isScrapped) {
        return tool; // Already active
    }

    const wasUnprinted = !tool.isPrinted;
    const projId = tool.project || tool.currentSite;
    const projIdStr = projId ? (projId._id ? projId._id.toString() : projId.toString()) : null;

    // Clean up internal prefixes from toolId
    let targetToolId = (tool.toolId || '')
        .replace(/^__TRASHED_[^_]+_/, '')
        .replace(/^__RESTORE_TEMP_[^_]+_/, '');

    let targetSerial = tool.originalSerialNumber || tool.serialNumber || 1;

    // For unprinted tools, ensure clean non-colliding Tool ID and Serial Number
    if (wasUnprinted && projIdStr) {
        const isObjId = mongoose.Types.ObjectId.isValid(projIdStr);
        const projFilter = {
            $or: [
                { project: projIdStr },
                ...(isObjId ? [{ project: new mongoose.Types.ObjectId(projIdStr) }] : []),
                { currentSite: projIdStr },
                ...(isObjId ? [{ currentSite: new mongoose.Types.ObjectId(projIdStr) }] : [])
            ]
        };

        const existingCollision = await Tool.findOne({
            ...projFilter,
            _id: { $ne: tool._id },
            isDeleted: { $ne: true },
            toolId: targetToolId
        }).select('_id').lean();

        if (existingCollision) {
            // Find highest serial currently in project to append cleanly at end
            const highestSerialDoc = await Tool.findOne({
                ...projFilter,
                _id: { $ne: tool._id },
                isDeleted: { $ne: true }
            }).sort({ serialNumber: -1 }).select('serialNumber').lean();

            let nextSerial = Math.max(1, (highestSerialDoc?.serialNumber || 0) + 1);
            let generatedId = ToolIdGenerator.generateToolId(tool, nextSerial);

            while (await Tool.findOne({ ...projFilter, _id: { $ne: tool._id }, isDeleted: { $ne: true }, toolId: generatedId }).select('_id').lean()) {
                nextSerial++;
                generatedId = ToolIdGenerator.generateToolId(tool, nextSerial);
            }

            targetSerial = nextSerial;
            targetToolId = generatedId;
        }
    }

    tool.toolId = targetToolId;
    tool.serialNumber = targetSerial;
    tool.qrLink = ToolIdGenerator.generateQrLink(targetToolId);
    tool.isDeleted = false;
    tool.isScrapped = false;
    tool.isDisposed = false;
    tool.disposedAt = null;
    tool.disposalChallanId = null;
    tool.disposalChallanNumber = '';
    tool.scrapDealer = null;
    tool.status = 'Available';
    tool.deletedAt = null;
    tool.deletedBy = null;
    tool.scrappedAt = null;
    tool.scrappedBy = null;
    await tool.save();

    const updatedTool = await Tool.findById(tool._id).populate('project').populate('currentSite').lean();

    const auditLog = new ToolAuditLog({
        user: {
            _id: user?._id,
            name: user?.name || user?.username || 'System User',
            email: user?.email || 'system@landt.com'
        },
        dateTime: new Date(),
        action: 'Restore Tool',
        store: updatedTool.currentSite || updatedTool.store,
        affectedToolsCount: 1,
        toolIds: [updatedTool.toolId],
        remarks: `Restored tool ${updatedTool.toolId}`
    });
    await auditLog.save();

    if (updatedTool.currentSite || updatedTool.store) {
        invalidateStoreStatusCache(updatedTool.currentSite || updatedTool.store);
    }
    invalidateStoreStatusCache();

    return updatedTool;
};

const bulkRestoreTools = async ({ toolIds, user }) => {
    if (!Array.isArray(toolIds) || toolIds.length === 0) {
        throw new Error('Specific tool IDs must be selected for bulk restore');
    }

    const scopeFilter = buildUserStoreFilter(user);
    const hasDisposed = await Tool.countDocuments({ _id: { $in: toolIds }, isDisposed: true, ...scopeFilter });
    if (hasDisposed > 0) {
        throw new Error('One or more selected tools have already been disposed via a Delivery Challan and cannot be restored');
    }

    const toolsToRestore = await Tool.find({
        _id: { $in: toolIds },
        ...scopeFilter,
        $or: [{ isDeleted: true }, { isScrapped: true }]
    })
        .select('_id toolId project currentSite store isPrinted originalSerialNumber serialNumber description metalType toolVariant capacity safeWorkingLoad dateOfSupply purchaserName')
        .lean();

    if (!toolsToRestore || toolsToRestore.length === 0) {
        return { count: 0, message: 'No deleted or scrapped tools found to restore' };
    }

    // Preload active toolIds and highest serial numbers once per unique project (avoids N+1 queries on thousands of tools)
    const unprintedProjIds = new Set();
    for (const tool of toolsToRestore) {
        if (!tool.isPrinted) {
            const projId = tool.project || tool.currentSite;
            if (projId) {
                unprintedProjIds.add(projId._id ? projId._id.toString() : projId.toString());
            }
        }
    }

    const existingToolIdsByProject = new Map();
    const projectHighestSerial = new Map();

    if (unprintedProjIds.size > 0) {
        const preloaded = await Promise.all(
            Array.from(unprintedProjIds).map(async (projIdStr) => {
                const isObjId = mongoose.Types.ObjectId.isValid(projIdStr);
                const projFilter = {
                    $or: [
                        { project: projIdStr },
                        ...(isObjId ? [{ project: new mongoose.Types.ObjectId(projIdStr) }] : []),
                        { currentSite: projIdStr },
                        ...(isObjId ? [{ currentSite: new mongoose.Types.ObjectId(projIdStr) }] : [])
                    ]
                };
                const activeDocs = await Tool.find({
                    ...projFilter,
                    _id: { $nin: toolIds },
                    isDeleted: { $ne: true }
                })
                    .select('toolId serialNumber')
                    .lean();
                return { projIdStr, activeDocs };
            })
        );

        for (const { projIdStr, activeDocs } of preloaded) {
            const idSet = new Set();
            let maxSerial = 1;
            for (const doc of activeDocs) {
                if (doc.toolId) idSet.add(doc.toolId);
                if (typeof doc.serialNumber === 'number' && doc.serialNumber > maxSerial) {
                    maxSerial = doc.serialNumber;
                }
            }
            existingToolIdsByProject.set(projIdStr, idSet);
            projectHighestSerial.set(projIdStr, maxSerial);
        }
    }

    const reservedToolIdsInBatch = new Set();
    const affectedStoreIds = new Set();
    const restoreOps = [];
    const targetToolIds = [];

    for (const tool of toolsToRestore) {
        const wasUnprinted = !tool.isPrinted;
        const projId = tool.project || tool.currentSite;
        const projIdStr = projId ? (projId._id ? projId._id.toString() : projId.toString()) : null;

        if (tool.currentSite) affectedStoreIds.add(tool.currentSite.toString());
        else if (tool.store) affectedStoreIds.add(tool.store.toString());

        const cleanToolId = (tool.toolId || '')
            .replace(/^__TRASHED_[^_]+_/, '')
            .replace(/^__RESTORE_TEMP_[^_]+_/, '');

        let finalSerial = tool.originalSerialNumber || tool.serialNumber || 1;
        let finalToolId = cleanToolId;

        if (wasUnprinted && projIdStr) {
            const existingSet = existingToolIdsByProject.get(projIdStr);
            const isCollidingInDb = existingSet ? existingSet.has(cleanToolId) : false;
            const isCollidingInBatch = reservedToolIdsInBatch.has(`${projIdStr}_${cleanToolId}`);

            if (isCollidingInDb || isCollidingInBatch) {
                let nextSerial = (projectHighestSerial.get(projIdStr) || 1) + 1;
                const toolData = { ...tool, isBulk: true };
                let generatedId = ToolIdGenerator.generateToolId(toolData, nextSerial);

                while (
                    reservedToolIdsInBatch.has(`${projIdStr}_${generatedId}`) ||
                    (existingSet ? existingSet.has(generatedId) : false)
                ) {
                    nextSerial++;
                    generatedId = ToolIdGenerator.generateToolId(toolData, nextSerial);
                }

                projectHighestSerial.set(projIdStr, nextSerial);
                finalSerial = nextSerial;
                finalToolId = generatedId;
            }
        }

        if (projIdStr) {
            reservedToolIdsInBatch.add(`${projIdStr}_${finalToolId}`);
        }

        const finalQrLink = ToolIdGenerator.generateQrLink(finalToolId);
        targetToolIds.push(finalToolId);

        restoreOps.push({
            updateOne: {
                filter: { _id: tool._id },
                update: {
                    $set: {
                        toolId: finalToolId,
                        serialNumber: finalSerial,
                        qrLink: finalQrLink,
                        isDeleted: false,
                        isScrapped: false,
                        status: 'Available',
                        deletedAt: null,
                        deletedBy: null,
                        scrappedAt: null,
                        scrappedBy: null
                    }
                }
            }
        });
    }

    const CHUNK_SIZE = 2000;
    for (let i = 0; i < restoreOps.length; i += CHUNK_SIZE) {
        await Tool.bulkWrite(restoreOps.slice(i, i + CHUNK_SIZE), { ordered: false });
    }

    const auditLog = new ToolAuditLog({
        user: {
            _id: user?._id,
            name: user?.name || user?.username || 'System User',
            email: user?.email || 'system@landt.com'
        },
        dateTime: new Date(),
        action: 'Bulk Restore Tools',
        affectedToolsCount: toolsToRestore.length,
        toolIds: targetToolIds.slice(0, 500),
        remarks: `Bulk restored ${toolsToRestore.length} tools`
    });
    await auditLog.save();

    for (const sId of affectedStoreIds) {
        invalidateStoreStatusCache(sId);
    }
    invalidateStoreStatusCache();

    return { count: toolsToRestore.length, auditLogId: auditLog._id };
};

const permanentDeleteToolById = async (id, user = {}) => {
    const scopeFilter = buildUserStoreFilter(user);
    const tool = await Tool.findOne({ _id: id, ...scopeFilter }).select('_id toolId project currentSite store isDeleted isPrinted').lean();
    if (!tool) throw new Error('Tool not found or outside your assigned stores');

    const projectId = tool.project || tool.currentSite;
    const toolIdStr = cleanTrashPrefix(tool.toolId) || tool._id.toString();
    const storeId = tool.currentSite || tool.store;
    // Resequence ONLY if an active unprinted tool was deleted directly (not already soft-deleted in Trash)
    const wasActiveUnprinted = !tool.isDeleted && !tool.isPrinted;

    await Tool.findByIdAndDelete(id);

    // Concurrently clean up any residual references (e.g. missing records or movement logs)
    await Promise.all([
        MissingTool.deleteMany({ tool: id }),
        ToolMovement.deleteMany({ tool: id })
    ]);

    // If an active tool was directly purged without being trashed first, resequence in background so HTTP response is instant
    if (projectId && wasActiveUnprinted) {
        setImmediate(async () => {
            try {
                await resequenceProjectToolSerials(projectId);
            } catch (err) {
                console.error('Background resequence error after permanentDeleteToolById:', err);
            }
        });
    }

    const auditLog = new ToolAuditLog({
        user: {
            _id: user?._id,
            name: user?.name || user?.username || 'System User',
            email: user?.email || 'system@landt.com'
        },
        dateTime: new Date(),
        action: 'Permanent Delete Tool',
        store: storeId,
        affectedToolsCount: 1,
        toolIds: [toolIdStr],
        remarks: `Permanently deleted tool ${toolIdStr}`
    });
    await auditLog.save();

    if (storeId) {
        invalidateStoreStatusCache(storeId);
    filterOptionsCache.clear();
    }
    invalidateStoreStatusCache();
    import('./dashboard.service.js').then((m) => m.invalidateDashboardCache?.()).catch(() => {});

    return { success: true, message: 'Tool permanently deleted' };
};

const bulkPermanentDeleteTools = async ({ toolIds, user }) => {
    if (!Array.isArray(toolIds) || toolIds.length === 0) {
        throw new Error('Specific tool IDs must be selected for bulk permanent delete');
    }

    const validToolIds = toolIds.map(id => safeObjectId(id)).filter(Boolean);
    if (validToolIds.length === 0) {
        return { count: 0, message: 'No valid tool IDs provided for permanent deletion' };
    }

    const scopeFilter = buildUserStoreFilter(user);
    const toolsToDelete = await Tool.find({ _id: { $in: validToolIds }, ...scopeFilter })
        .select('_id toolId project currentSite store isDeleted isPrinted')
        .lean();

    if (!toolsToDelete || toolsToDelete.length === 0) {
        return { count: 0, message: 'No matching tools found for permanent deletion' };
    }

    const scopedIds = toolsToDelete.map(t => t._id);

    const activeAffectedProjectIds = new Set();
    const affectedStoreIds = new Set();
    const targetToolIds = [];

    for (const tool of toolsToDelete) {
        targetToolIds.push(cleanTrashPrefix(tool.toolId) || tool._id.toString());
        if (tool.currentSite) affectedStoreIds.add(tool.currentSite.toString());
        else if (tool.store) affectedStoreIds.add(tool.store.toString());

        // Resequence ONLY if an active unprinted tool was purged directly (not already in Trash)
        if (!tool.isDeleted && !tool.isPrinted) {
            if (tool.project) activeAffectedProjectIds.add(tool.project.toString());
            else if (tool.currentSite) activeAffectedProjectIds.add(tool.currentSite.toString());
        }
    }

    await Tool.deleteMany({ _id: { $in: scopedIds } });

    // Clean up any residual dangling references concurrently
    await Promise.all([
        MissingTool.deleteMany({ tool: { $in: scopedIds } }),
        ToolMovement.deleteMany({ tool: { $in: scopedIds } })
    ]);

    // Resequence active tools in background only if non-trashed tools were deleted
    if (activeAffectedProjectIds.size > 0) {
        setImmediate(async () => {
            for (const projId of activeAffectedProjectIds) {
                try {
                    await resequenceProjectToolSerials(projId);
                } catch (err) {
                    console.error('Background resequence error after bulkPermanentDeleteTools:', err);
                }
            }
        });
    }

    const auditLog = new ToolAuditLog({
        user: {
            _id: user?._id,
            name: user?.name || user?.username || 'System User',
            email: user?.email || 'system@landt.com'
        },
        dateTime: new Date(),
        action: 'Bulk Permanent Delete Tools',
        affectedToolsCount: toolsToDelete.length,
        toolIds: targetToolIds.slice(0, 500),
        remarks: `Permanently deleted ${toolsToDelete.length} tools`
    });
    await auditLog.save();

    for (const sId of affectedStoreIds) {
        invalidateStoreStatusCache(sId);
    }
    invalidateStoreStatusCache();
    import('./dashboard.service.js').then((m) => m.invalidateDashboardCache?.()).catch(() => {});

    return { count: toolsToDelete.length, auditLogId: auditLog._id };
};

const exportToolsByStoreId = async (storeId, params = {}) => {
    const { sortBy = 'createdAt', sortOrder = 'desc', exportScope = 'filtered', exportType = 'excel' } = params;
    const isAll = !storeId || storeId === 'all';
    const query = {
        isDeleted: { $ne: true }
    };

    if (!isAll) {
        query.$or = [
            { currentSite: storeId },
            { store: storeId }
        ];
    } else if (params.userStores !== undefined || params.userProjects !== undefined) {
        const userStores = Array.isArray(params.userStores) ? params.userStores : [];
        const userProjects = Array.isArray(params.userProjects) ? params.userProjects : [];
        const scopeOr = [];
        if (userStores.length > 0) {
            const userStoreObjIds = userStores.map(s => mongoose.Types.ObjectId.isValid(s) ? new mongoose.Types.ObjectId(s) : s);
            scopeOr.push({ currentSite: { $in: userStoreObjIds } }, { store: { $in: userStoreObjIds } });
        }
        if (userProjects.length > 0) {
            const userProjObjIds = userProjects.map(p => mongoose.Types.ObjectId.isValid(p) ? new mongoose.Types.ObjectId(p) : p);
            scopeOr.push({ project: { $in: userProjObjIds } });
        }
        if (scopeOr.length > 0) {
            query.$or = scopeOr;
        } else {
            query._id = { $in: [] };
        }
    }

    if (params.assignedToolIds !== undefined) {
        const assignedIds = Array.isArray(params.assignedToolIds)
            ? params.assignedToolIds
            : String(params.assignedToolIds).split(',').map(s => s.trim()).filter(Boolean);
        const validAssignedIds = assignedIds.map(id => safeObjectId(id)).filter(Boolean);
        if (validAssignedIds.length > 0) {
            query._id = { $in: validAssignedIds.map(id => new mongoose.Types.ObjectId(id)) };
        } else {
            query._id = { $in: [] };
        }
    }

    if (exportScope === 'filtered') {
        await applyAdvancedFilters(query, params);
    }

    const validSort = safeSortField(sortBy, ['createdAt', 'toolId', 'serialNumber', 'description', 'status', 'toolCode'], 'createdAt');
    const sort = { [validSort]: sortOrder === 'asc' ? 1 : -1 };

    const tools = await Tool.find(query)
        .populate('project', 'name projectCode')
        .populate('currentSite', 'name location')
        .sort(sort)
        .lean();

    const data = tools.map(t => {
        const rawValidation = (t.validityPeriod && t.validityPeriod !== 'N/A')
            ? t.validityPeriod
            : (t.customFields?.validation || t.customFields?.validityPeriod || t.validityPeriod || '');
        let resolvedValidation = rawValidation;
        if (!resolvedValidation || String(resolvedValidation).trim() === '') {
            const purchaser = (t.purchaserName || t.customFields?.purchaserName || '').trim().toLowerCase();
            resolvedValidation = (purchaser === 'third party inspection' || purchaser.includes('third party inspection')) ? '1 Year' : '3 Years';
        }
        return {
            'description': sanitizeSpreadsheetCell(t.description || ''),
            'make': sanitizeSpreadsheetCell(t.makeYear || ''),
            'capacity': sanitizeSpreadsheetCell(t.capacity || ''),
            'safe_working_load': sanitizeSpreadsheetCell(t.safeWorkingLoad || ''),
            'purchaser_name': sanitizeSpreadsheetCell(t.purchaserName || ''),
            'supplier_code': sanitizeSpreadsheetCell(t.supplierCode || ''),
            'date_of_supply': sanitizeSpreadsheetCell(t.dateOfSupply || ''),
            'tool_type': sanitizeSpreadsheetCell(t.toolType || ''),
            'metal_type': sanitizeSpreadsheetCell(t.metalType || ''),
            'tool_varient': sanitizeSpreadsheetCell(t.toolVariant || ''),
            'purchaser_contact': sanitizeSpreadsheetCell(t.purchaserContact || ''),
            'job_code': sanitizeSpreadsheetCell(t.jobCode || ''),
            'job_description': sanitizeSpreadsheetCell(t.jobDescription || ''),
            'current_site': sanitizeSpreadsheetCell(t.currentSite ? (t.currentSite.name || t.currentSite.location || '') : ''),
            'validation': sanitizeSpreadsheetCell(resolvedValidation),
            'ITEM_CODE': sanitizeSpreadsheetCell(t.toolCode || ''),
            'tool id creation': sanitizeSpreadsheetCell(t.toolId || ''),
            'QR LINK ': sanitizeSpreadsheetCell(t.qrLink || '')
        };
    });

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'L&T Tool Tracking System';
    workbook.created = new Date();
    const worksheet = workbook.addWorksheet('Tools');

    const headers = data.length > 0
        ? Object.keys(data[0])
        : [
            'description', 'make', 'capacity', 'safe_working_load', 'purchaser_name',
            'supplier_code', 'date_of_supply', 'tool_type', 'metal_type', 'tool_varient',
            'purchaser_contact', 'job_code', 'job_description', 'current_site', 'validation',
            'ITEM_CODE', 'tool id creation', 'QR LINK '
        ];

    worksheet.columns = headers.map((h) => ({ header: h, key: h, width: Math.max(h.length + 4, 18) }));
    data.forEach((row) => worksheet.addRow(row));

    const buffer = exportType === 'csv'
        ? await workbook.csv.writeBuffer()
        : await workbook.xlsx.writeBuffer();

    return Buffer.from(buffer);
};

const getToolById = async (id, storeId = null, projectId = null) => {
    if (!id) return null;
    const rawStr = String(id).trim();
    if (!rawStr) return null;

    const escaped = rawStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // 1. If valid Mongo ObjectId, try direct lookup by _id first
    if (mongoose.Types.ObjectId.isValid(rawStr) && String(new mongoose.Types.ObjectId(rawStr)) === rawStr) {
        const query = { _id: rawStr, isDeleted: { $ne: true } };
        if (storeId && mongoose.Types.ObjectId.isValid(storeId)) {
            query.$or = [{ currentSite: storeId }, { store: storeId }];
        }
        if (projectId && mongoose.Types.ObjectId.isValid(projectId)) {
            query.project = projectId;
        }
        const toolById = await Tool.findOne(query).populate('project').populate('currentSite').lean();
        if (toolById) return toolById;
    }

    // 2. Build search conditions (exact, suffix/serial, numeric serial)
    const searchConditions = [
        { toolId: { $regex: `^${escaped}$`, $options: 'i' } },
        { toolCode: { $regex: `^${escaped}$`, $options: 'i' } },
        { toolId: { $regex: `${escaped}$`, $options: 'i' } },
        { toolCode: { $regex: `${escaped}$`, $options: 'i' } }
    ];

    if (rawStr.length >= 3) {
        searchConditions.push({ toolId: { $regex: escaped, $options: 'i' } });
    }

    const numVal = parseInt(rawStr, 10);
    if (!isNaN(numVal) && numVal > 0 && /^\d+$/.test(rawStr)) {
        searchConditions.push({ serialNumber: numVal });
        searchConditions.push({ originalSerialNumber: numVal });
    }

    const andConditions = [
        { $or: searchConditions },
        { isDeleted: { $ne: true } }
    ];

    if (storeId && mongoose.Types.ObjectId.isValid(storeId)) {
        andConditions.push({
            $or: [
                { currentSite: storeId },
                { store: storeId }
            ]
        });
    }

    if (projectId && mongoose.Types.ObjectId.isValid(projectId)) {
        andConditions.push({ project: projectId });
    }

    const candidates = await Tool.find({ $and: andConditions }).populate('project').populate('currentSite').lean();
    if (!candidates || candidates.length === 0) return null;

    const lowerRaw = rawStr.toLowerCase();

    // Prioritize exact match
    const exactMatch = candidates.find(t => 
        (t.toolId && t.toolId.toLowerCase() === lowerRaw) || 
        (t.toolCode && t.toolCode.toLowerCase() === lowerRaw)
    );
    if (exactMatch) return exactMatch;

    // Prioritize suffix match (e.g., '0001' matches 'SSSSOP0050825UE0001')
    const suffixMatch = candidates.find(t => 
        (t.toolId && t.toolId.toLowerCase().endsWith(lowerRaw)) || 
        (t.toolCode && t.toolCode.toLowerCase().endsWith(lowerRaw))
    );
    if (suffixMatch) return suffixMatch;

    // Prioritize serial number match
    if (!isNaN(numVal)) {
        const serialMatch = candidates.find(t => t.serialNumber === numVal || t.originalSerialNumber === numVal);
        if (serialMatch) return serialMatch;
    }

    return candidates[0];
};

const getToolFilterOptions = async (storeId, user = null, scopeParams = {}) => {
    const isAll = !storeId || storeId === 'all';
    const storeKey = isAll ? 'all' : (storeId ? storeId.toString() : '');
    const roleKey = user?.role || 'anon';
    const actorKey = user?._id ? String(user._id) : 'none';
    const cacheKey = `${storeKey}_${roleKey}_${actorKey}`;
    const now = Date.now();
    const cached = filterOptionsCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
        return cached.options;
    }

    const isObjId = !isAll && mongoose.Types.ObjectId.isValid(storeId);
    const storeObj = isObjId ? new mongoose.Types.ObjectId(storeId) : storeId;
    const storeQuery = {
        isDeleted: { $ne: true }
    };
    if (!isAll) {
        storeQuery.$or = [
            { currentSite: storeObj },
            ...(isObjId ? [{ currentSite: storeId.toString() }] : []),
            { store: storeObj },
            ...(isObjId ? [{ store: storeId.toString() }] : [])
        ];
    } else if (user && user.role !== 'Admin') {
        if (user.role === 'Vendor') {
            const ids = Array.isArray(scopeParams.assignedToolIds) ? scopeParams.assignedToolIds : [];
            storeQuery._id = { $in: ids };
        } else {
            const scopeFilter = buildUserStoreFilter(user);
            if (Object.keys(scopeFilter).length > 0) {
                Object.assign(storeQuery, scopeFilter);
            }
        }
    }
    if (user?.role === 'Vendor' && !isAll) {
        const ids = Array.isArray(scopeParams.assignedToolIds) ? scopeParams.assignedToolIds : [];
        storeQuery._id = { $in: ids };
    }

    // Categorical fields that are displayed in dropdown select menus
    const categoricalFields = [
        'toolType', 'status', 'toolVariant', 'makeYear',
        'capacity', 'safeWorkingLoad', 'metalType',
        'purchaserName', 'supplierCode', 'validityPeriod', 'jobCode'
    ];

    const options = {};
    await Promise.all(categoricalFields.map(async (field) => {
        let values = [];
        if (field === 'validityPeriod') {
            const [coreVals, customValidationVals, customPeriodVals] = await Promise.all([
                Tool.distinct('validityPeriod', storeQuery),
                Tool.distinct('customFields.validation', storeQuery),
                Tool.distinct('customFields.validityPeriod', storeQuery)
            ]);
            values = Array.from(new Set([...coreVals, ...customValidationVals, ...customPeriodVals]));
        } else if (field === 'status') {
            values = ['Available', 'Moving', 'Repair', 'Printed', 'Not Printed'];
        } else {
            values = await Tool.distinct(field, storeQuery);
        }
        options[field] = values
            .filter(v => v !== null && v !== undefined && String(v).trim() !== '')
            .map(String)
            .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    }));

    filterOptionsCache.set(cacheKey, { options, expiresAt: now + 5 * 60 * 1000 });
    return options;
};

const bulkEditTools = async ({ storeId, toolIds, filterCriteria, updates, user }) => {
    const sanitizedUpdates = stripDangerousKeys(updates, [
        'isDeleted', 'isScrapped', 'isDisposed', 'isPrinted',
        'deletedAt', 'deletedBy', 'scrappedAt', 'scrappedBy',
        'disposedAt', 'disposalChallanId', 'disposalChallanNumber',
        'inspectedBy', 'inspectedAt', 'extensionApprovedBy', 'extensionApprovedAt',
        'printedBy', 'printedAt', 'project', 'currentSite', 'store',
        'serialNumber', 'toolId', 'qrLink', 'customFields'
    ]);

    if (!sanitizedUpdates || Object.keys(sanitizedUpdates).length === 0) {
        throw new Error('No valid fields provided for bulk edit');
    }

    if (!Array.isArray(toolIds) || toolIds.length === 0) {
        throw new Error('Specific tool IDs must be selected for bulk edit');
    }

    const validToolIds = toolIds.map(id => safeObjectId(id)).filter(Boolean);
    if (validToolIds.length === 0) {
        throw new Error('No valid tool IDs selected for bulk edit');
    }

    const scopeFilter = buildUserStoreFilter(user);
    const query = {
        _id: { $in: validToolIds },
        isDeleted: { $ne: true },
        ...scopeFilter
    };

    if (storeId && storeId !== 'all') {
        const validStoreId = safeObjectId(storeId);
        if (!validStoreId) {
            throw new Error('Invalid store ID');
        }
        const storeOr = { $or: [{ currentSite: validStoreId }, { store: validStoreId }] };
        if (query.$or) {
            query.$and = [{ $or: query.$or }, storeOr];
            delete query.$or;
        } else {
            query.$or = storeOr.$or;
        }
    }

    const toolsToUpdate = await Tool.find(query);

    if (!toolsToUpdate || toolsToUpdate.length === 0) {
        return { count: 0, message: 'No matching tools found to update' };
    }

    const corePaths = Object.keys(Tool.schema.paths);
    const snapshots = [];
    const targetToolIds = [];

    // Fields that affect Tool ID prefix
    const PREFIX_FIELDS = [
        'description',
        'metalType',
        'toolVariant',
        'capacity',
        'safeWorkingLoad',
        'dateOfSupply',
        'purchaserName'
    ];
    const isPrefixAffected = PREFIX_FIELDS.some(
        (field) => sanitizedUpdates[field] !== undefined && sanitizedUpdates[field] !== null && String(sanitizedUpdates[field]).trim() !== ''
    );

    const bulkOps = [];
    const idSyncList = [];

    for (const tool of toolsToUpdate) {
        const oldToolId = tool.toolId || tool._id.toString();
        targetToolIds.push(oldToolId);
        const oldValues = {};
        const newValues = {};
        const updateSet = {};

        for (const [key, value] of Object.entries(sanitizedUpdates)) {
            if (value === undefined || value === null || value === '' || key.includes('.') || key.startsWith('$')) continue;

            if (key === 'validityPeriod' || key === 'validation') {
                const cleanVal = normalizeValidityPeriod(String(value).trim());
                oldValues[key] = tool[key] || (tool.customFields?.get ? tool.customFields.get(key) : tool.customFields?.[key]);
                newValues[key] = cleanVal;

                tool.validityPeriod = cleanVal;
                tool.validation = cleanVal;
                updateSet.validityPeriod = cleanVal;
                updateSet.validation = cleanVal;
                updateSet['customFields.validation'] = cleanVal;
                updateSet['customFields.validityPeriod'] = cleanVal;

                if (!tool.customFields) tool.customFields = new Map();
                if (typeof tool.customFields.set === 'function') {
                    tool.customFields.set('validation', cleanVal);
                    tool.customFields.set('validityPeriod', cleanVal);
                } else {
                    tool.customFields.validation = cleanVal;
                    tool.customFields.validityPeriod = cleanVal;
                }
                continue;
            }

            let finalValue = value;
            if (corePaths.includes(key)) {
                oldValues[key] = tool[key];
                newValues[key] = finalValue;
                tool[key] = finalValue;
                updateSet[key] = finalValue;
            } else {
                oldValues[key] = tool.customFields ? (typeof tool.customFields.get === 'function' ? tool.customFields.get(key) : tool.customFields[key]) : undefined;
                newValues[key] = finalValue;
                if (!tool.customFields) tool.customFields = new Map();
                if (typeof tool.customFields.set === 'function') {
                    tool.customFields.set(key, finalValue);
                } else {
                    tool.customFields[key] = finalValue;
                }
                updateSet[`customFields.${key}`] = finalValue;
            }
        }

        // Only recalculate toolId if prefix fields actually changed AND tool is not already printed
        let newToolId = tool.toolId;
        if (!tool.isPrinted && isPrefixAffected) {
            let serialNum = tool.serialNumber;
            if (!serialNum || isNaN(serialNum)) {
                const match = (tool.toolId || '').match(/\d+$/);
                serialNum = match ? parseInt(match[0], 10) : 1;
            }
            const candidateToolId = ToolIdGenerator.generateToolId(tool, serialNum);
            if (candidateToolId !== oldToolId) {
                // Check if candidate ID is already taken by another tool in the same project
                const conflict = await Tool.findOne({
                    _id: { $ne: tool._id },
                    project: tool.project,
                    toolId: candidateToolId
                }).select('_id').lean();

                if (!conflict) {
                    newToolId = candidateToolId;
                    updateSet.toolId = newToolId;
                    updateSet.qrLink = ToolIdGenerator.generateQrLink(newToolId);
                    tool.toolId = newToolId;
                    tool.qrLink = updateSet.qrLink;
                    idSyncList.push({ toolId: tool._id, oldToolId, newToolId });
                } else {
                    console.warn(`[BulkEdit] Preserving existing toolId ${oldToolId} due to collision with ${candidateToolId}`);
                }
            }
        }

        if (sanitizedUpdates.validityPeriod !== undefined || sanitizedUpdates.validation !== undefined || sanitizedUpdates.dateOfSupply !== undefined || sanitizedUpdates.validationStartDate !== undefined || !tool.nextInspectionDueDate) {
            const nextDueDate = computeToolExpiryDate(tool);
            tool.nextInspectionDueDate = nextDueDate;
            updateSet.nextInspectionDueDate = nextDueDate;
        }

        if (sanitizedUpdates.description !== undefined || !tool.assemblyFamily) {
            const partInfo = classifyToolPart(tool.description);
            tool.partType = partInfo.partType;
            tool.assemblyFamily = partInfo.assemblyFamily;
            updateSet.partType = partInfo.partType;
            updateSet.assemblyFamily = partInfo.assemblyFamily;
        }

        bulkOps.push({
            updateOne: {
                filter: { _id: tool._id },
                update: { $set: updateSet }
            }
        });

        if (snapshots.length < 200) {
            snapshots.push({
                toolId: newToolId || oldToolId,
                _id: tool._id,
                oldValues,
                newValues
            });
        }
    }

    // Execute updates in batches of 500 for lightning-fast, failure-safe execution
    const BATCH_SIZE = 500;
    for (let i = 0; i < bulkOps.length; i += BATCH_SIZE) {
        const batch = bulkOps.slice(i, i + BATCH_SIZE);
        await Tool.bulkWrite(batch, { ordered: false });
    }

    // Sync any ID references if IDs were legitimately regenerated
    for (const item of idSyncList) {
        await syncToolIdReferences(item.toolId, item.oldToolId, item.newToolId);
    }

    const auditLog = new ToolAuditLog({
        user: {
            _id: user?._id,
            name: user?.name || 'System User',
            email: user?.email || 'system@landt.com'
        },
        dateTime: new Date(),
        action: 'Bulk Edit',
        store: storeId || undefined,
        affectedToolsCount: toolsToUpdate.length,
        toolIds: targetToolIds.slice(0, 1000),
        updatesApplied: sanitizedUpdates,
        snapshots,
        remarks: `Bulk updated ${toolsToUpdate.length} tools`
    });

    await auditLog.save();

    invalidateStoreStatusCache(storeId);
    filterOptionsCache.clear();
    return {
        count: toolsToUpdate.length,
        auditLogId: auditLog._id
    };
};

const transferTools = async ({ sourceStoreId, destinationStoreId, toolIds, remarks = '', user = {} }) => {
    if (!sourceStoreId || !destinationStoreId) {
        throw new Error('Source Store and Destination Store are required');
    }

    if (sourceStoreId.toString() === destinationStoreId.toString()) {
        throw new Error('Source Store and Destination Store must be different');
    }

    if (!Array.isArray(toolIds) || toolIds.length === 0) {
        throw new Error('At least one tool must be selected for transfer');
    }

    const { Store } = await import('../models/store.model.js');
    const [sourceStore, destinationStore] = await Promise.all([
        Store.findById(sourceStoreId).populate('project'),
        Store.findById(destinationStoreId).populate('project')
    ]);

    if (!sourceStore) {
        throw new Error('Source Store not found');
    }

    if (!destinationStore) {
        throw new Error('Destination Store not found');
    }

    // Business Rule Check: Stores MUST belong to the SAME project!
    const sourceProjId = sourceStore.project?._id ? sourceStore.project._id.toString() : sourceStore.project?.toString();
    const destProjId = destinationStore.project?._id ? destinationStore.project._id.toString() : destinationStore.project?.toString();

    if (!sourceProjId || !destProjId || sourceProjId !== destProjId) {
        throw new Error('Cross-project tool transfers are prohibited. Tools can only be transferred between stores belonging to the same project.');
    }

    const query = {
        _id: { $in: toolIds },
        $or: [
            { currentSite: sourceStoreId },
            { store: sourceStoreId }
        ],
        isDeleted: { $ne: true },
        isScrapped: { $ne: true }
    };

    const toolsToTransfer = await Tool.find(query);
    if (!toolsToTransfer || toolsToTransfer.length === 0) {
        throw new Error('No active eligible tools found in source store for transfer');
    }

    const unprintedTools = toolsToTransfer.filter(t => !t.isPrinted);
    if (unprintedTools.length > 0) {
        const unprintedLabels = unprintedTools.map(t => t.toolId || t.toolCode || t.description || t._id.toString()).join(', ');
        throw new Error(`Cannot transfer tools: Tool(s) [${unprintedLabels}] are not marked as Printed. All selected tools must be printed before performing an inter-store Transfer.`);
    }

    const repairTools = toolsToTransfer.filter(t => (t.status || '').toLowerCase() === 'repair');
    if (repairTools.length > 0) {
        const labels = repairTools.map(t => t.toolId || t.toolCode || t.description || t._id.toString()).join(', ');
        throw new Error(`Cannot transfer tools: Tool(s) [${labels}] are currently under Repair and cannot be transferred.`);
    }

    const { createStoreTransferChallan } = await import('./challan.service.js');
    const transferChallan = await createStoreTransferChallan({
        sourceStore: {
            _id: sourceStore._id,
            name: sourceStore.name,
            storeCode: sourceStore.storeCode || '',
            location: sourceStore.location || ''
        },
        destinationStore: {
            _id: destinationStore._id,
            name: destinationStore.name,
            storeCode: destinationStore.storeCode || '',
            location: destinationStore.location || ''
        },
        project: {
            _id: sourceStore.project?._id || sourceStore.project,
            name: sourceStore.project?.name || '',
            projectCode: sourceStore.project?.projectCode || ''
        },
        items: toolsToTransfer.map(t => ({
            _id: t._id,
            toolId: t.toolId || t._id.toString(),
            description: t.description || '',
            toolCode: t.toolCode || '',
            category: t.toolType || t.category || '',
            capacity: t.capacity || '',
            safeWorkingLoad: t.safeWorkingLoad || '',
            serialNumber: t.serialNumber || '',
            makeYear: t.makeYear || '',
            remarks: t.remarks || ''
        })),
        remarks
    }, user);

    const transferRef = transferChallan.challanNumber;
    const snapshots = [];
    const movementDocs = [];
    const targetToolIdStrings = [];

    for (const tool of toolsToTransfer) {
        const oldStoreName = sourceStore.name || 'Source Store';
        const newStoreName = destinationStore.name || 'Destination Store';
        targetToolIdStrings.push(tool.toolId || tool._id.toString());

        snapshots.push({
            toolId: tool.toolId || tool._id.toString(),
            _id: tool._id,
            oldValues: { store: sourceStore._id, currentSite: sourceStore._id },
            newValues: { store: destinationStore._id, currentSite: destinationStore._id }
        });

        // Update tool location while preserving Tool ID, serial, QR code & specifications
        tool.currentSite = destinationStore._id;
        tool.store = destinationStore._id;
        if (remarks && remarks.trim()) {
            tool.remarks = tool.remarks ? `${tool.remarks} | ${remarks.trim()}` : remarks.trim();
        }
        await tool.save();

        movementDocs.push({
            tool: tool._id,
            toolIdStr: tool.toolId || tool._id.toString(),
            description: tool.description || '',
            movementType: 'Transfer',
            from: `${oldStoreName} (${sourceStore.storeCode || 'STORE'})`,
            to: `${newStoreName} (${destinationStore.storeCode || 'STORE'})`,
            referenceNumber: transferRef,
            date: new Date(),
            userId: user?._id || null,
            userEmail: user?.email || 'system@landt.com',
            user: user?.name || user?.username || 'System User',
            remarks: remarks.trim() || `Transferred from ${oldStoreName} to ${newStoreName}`
        });
    }

    if (movementDocs.length > 0) {
        const { ToolMovement } = await import('../models/toolMovement.model.js');
        await ToolMovement.insertMany(movementDocs);
    }

    const auditLog = new ToolAuditLog({
        user: {
            _id: user?._id,
            name: user?.name || 'System User',
            email: user?.email || 'system@landt.com'
        },
        dateTime: new Date(),
        action: 'Intra-Project Store Transfer',
        store: destinationStore._id,
        affectedToolsCount: toolsToTransfer.length,
        toolIds: targetToolIdStrings,
        updatesApplied: {
            fromStore: sourceStore.name,
            toStore: destinationStore.name,
            transferRef
        },
        snapshots,
        remarks: remarks.trim() || `Transferred ${toolsToTransfer.length} tools from ${sourceStore.name} to ${destinationStore.name}`
    });

    await auditLog.save();

    invalidateStoreStatusCache(sourceStoreId);
    invalidateStoreStatusCache(destinationStoreId);

    return {
        count: toolsToTransfer.length,
        transferRef,
        challan: transferChallan,
        sourceStore: { _id: sourceStore._id, name: sourceStore.name },
        destinationStore: { _id: destinationStore._id, name: destinationStore.name },
        auditLogId: auditLog._id
    };
};

const parseFlexibleDateHelper = (raw) => {
    if (!raw) return null;
    if (raw instanceof Date && !isNaN(raw.getTime())) return raw;
    const str = String(raw).trim();
    if (!str || str === 'N/A' || str === '-') return null;

    if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
        const parsed = new Date(str);
        if (!isNaN(parsed.getTime())) return parsed;
    }

    const parts = str.split(/[\/\-\.]/);
    if (parts.length === 3) {
        let p0 = parseInt(parts[0], 10);
        let p1 = parseInt(parts[1], 10);
        let p2 = parseInt(parts[2], 10);
        if (!isNaN(p0) && !isNaN(p1) && !isNaN(p2)) {
            if (p0 >= 1970 && p0 <= 2100) {
                const d = new Date(p0, p1 - 1, p2);
                if (!isNaN(d.getTime())) return d;
            }
            if (p2 >= 1970 && p2 <= 2100) {
                if (p0 > 12) {
                    const d = new Date(p2, p1 - 1, p0);
                    if (!isNaN(d.getTime())) return d;
                }
                const d = new Date(p2, p1 - 1, p0);
                if (!isNaN(d.getTime())) return d;
            }
        }
    }

    const fallback = new Date(str);
    if (!isNaN(fallback.getTime())) return fallback;
    return null;
};

const inspectTools = async ({ toolIds, result, action, validation, remarks = '', user }) => {
    if (!Array.isArray(toolIds) || toolIds.length === 0) {
        throw new Error('Please select at least one tool to inspect');
    }

    if (!['Pass', 'Fail'].includes(result)) {
        throw new Error("Inspection result must be either 'Pass' or 'Fail'");
    }

    if (result === 'Pass') {
        if (!validation || typeof validation !== 'string' || !validation.trim()) {
            throw new Error('Validation period is required when marking inspection as Pass');
        }
    } else {
        if (!['Repair', 'Scrap'].includes(action)) {
            throw new Error("Action for failed inspection must be either 'Repair' or 'Scrap'");
        }
    }

    const scopeFilter = buildUserStoreFilter(user);
    const tools = await Tool.find({ _id: { $in: toolIds }, ...scopeFilter });
    if (!tools || tools.length === 0) {
        throw new Error('No tools found for the selected IDs or assigned stores');
    }

    // Validation 1: Cannot inspect tools that are already scrapped or disposed
    const scrappedOrDisposed = tools.filter(t => t.isScrapped || t.isDisposed);
    if (scrappedOrDisposed.length > 0) {
        const labels = scrappedOrDisposed.map(t => t.toolId || t._id).join(', ');
        throw new Error(`Tool(s) [${labels}] are already marked as Scrapped or Disposed and cannot be inspected`);
    }

    // Validation 2: Cannot inspect tools in transit / moving
    const movingTools = tools.filter(t => ['moving', 'in transit', 'transit'].includes((t.status || '').toLowerCase()));
    if (movingTools.length > 0) {
        const labels = movingTools.map(t => t.toolId || t._id).join(', ');
        throw new Error(`Tool(s) [${labels}] are currently in transit / moving and cannot be inspected`);
    }

    // Validation 3: Cannot inspect tools already in Repair
    const repairTools = tools.filter(t => (t.status || '').toLowerCase() === 'repair');
    if (repairTools.length > 0) {
        const labels = repairTools.map(t => t.toolId || t._id).join(', ');
        throw new Error(`Tool(s) [${labels}] are currently under Repair and cannot undergo inspection until repair is resolved`);
    }

    const userInfo = {
        _id: user?._id || null,
        name: user?.name || user?.username || 'Quality Inspector',
        email: user?.email || 'quality@landt.com'
    };

    const targetToolIds = [];
    const now = new Date();

    if (result === 'Pass') {
        const cleanValidation = validation.trim();
        const yearsMatch = cleanValidation.match(/(\d+)/);
        const years = yearsMatch ? parseInt(yearsMatch[1], 10) : 1;

        for (const tool of tools) {
            targetToolIds.push(tool.toolId || tool._id.toString());

            // 1. Resolve start date (validationStartDate -> dateOfSupply -> createdAt -> now)
            let startDate = parseFlexibleDateHelper(
                tool.validationStartDate ||
                (tool.customFields?.get ? tool.customFields.get('validationStartDate') : tool.customFields?.validationStartDate) ||
                tool.dateOfSupply ||
                (tool.customFields?.get ? tool.customFields.get('dateOfSupply') : tool.customFields?.dateOfSupply) ||
                tool.createdAt ||
                now
            );
            if (!startDate) startDate = now;

            tool.validityPeriod = cleanValidation;
            tool.validation = cleanValidation;
            if (!tool.customFields) tool.customFields = new Map();
            if (tool.customFields.set) {
                tool.customFields.set('validation', cleanValidation);
                tool.customFields.set('validityPeriod', cleanValidation);
            }

            const computedExpiry = computeToolExpiryDate({
                validationStartDate: now,
                dateOfSupply: startDate,
                validityPeriod: cleanValidation,
                customFields: tool.customFields
            });

            tool.lastInspectionDate = now;
            tool.nextInspectionDueDate = computedExpiry;
            tool.inspectionStatus = 'Pass';
            tool.inspectionResult = 'Pass';
            tool.inspectionAction = 'Pass';
            tool.inspectedBy = userInfo;
            tool.inspectedAt = now;
            tool.status = 'Available';

            if (!tool.inspectionHistory) tool.inspectionHistory = [];
            tool.inspectionHistory.push({
                result: 'Pass',
                action: 'Pass',
                validation: cleanValidation,
                expiryDate: computedExpiry,
                inspectedBy: userInfo,
                inspectedAt: now,
                notes: remarks.trim()
            });

            await tool.save();
        }

        const auditLog = new ToolAuditLog({
            user: userInfo,
            dateTime: now,
            action: 'Tool Inspection - Pass',
            store: tools[0]?.currentSite || tools[0]?.store,
            affectedToolsCount: tools.length,
            toolIds: targetToolIds,
            remarks: `Inspection Pass for ${tools.length} tool(s). Validation set to ${cleanValidation}${remarks ? ` - Notes: ${remarks.trim()}` : ''}`
        });
        await auditLog.save();

        return {
            count: tools.length,
            result: 'Pass',
            action: 'Pass',
            validation: cleanValidation,
            message: `${tools.length} tool(s) marked as Inspection Pass with ${cleanValidation} validation period`
        };
    } else {
        // Fail: Repair or Scrap
        if (action === 'Repair') {
            for (const tool of tools) {
                targetToolIds.push(tool.toolId || tool._id.toString());
                tool.status = 'Repair';
                tool.inspectionStatus = 'Fail';
                tool.inspectionResult = 'Fail';
                tool.inspectionAction = 'Repair';
                tool.lastInspectionDate = now;
                tool.inspectedBy = userInfo;
                tool.inspectedAt = now;

                if (!tool.inspectionHistory) tool.inspectionHistory = [];
                tool.inspectionHistory.push({
                    result: 'Fail',
                    action: 'Repair',
                    validation: tool.validityPeriod,
                    expiryDate: tool.nextInspectionDueDate,
                    inspectedBy: userInfo,
                    inspectedAt: now,
                    notes: remarks.trim() || 'Defect detected - Sent to Repair'
                });

                await tool.save();
            }

            const auditLog = new ToolAuditLog({
                user: userInfo,
                dateTime: now,
                action: 'Tool Inspection - Fail (Repair)',
                store: tools[0]?.currentSite || tools[0]?.store,
                affectedToolsCount: tools.length,
                toolIds: targetToolIds,
                remarks: remarks ? `Inspection Fail: Sent to Repair - ${remarks.trim()}` : `Inspection Fail: Sent to Repair`
            });
            await auditLog.save();

            return {
                count: tools.length,
                result: 'Fail',
                action: 'Repair',
                message: `${tools.length} tool(s) marked as Fail and routed to Repair. Operations restricted.`
            };
        } else {
            // action === 'Scrap'
            for (const tool of tools) {
                targetToolIds.push(tool.toolId || tool._id.toString());
                tool.status = 'Scrapped';
                tool.isScrapped = true;
                tool.isDisposed = false;
                tool.scrappedAt = now;
                tool.scrappedBy = userInfo;
                tool.scrapReason = remarks.trim() || 'Failed Inspection - Moved to Scrap';
                tool.inspectionStatus = 'Fail';
                tool.inspectionResult = 'Fail';
                tool.inspectionAction = 'Scrap';
                tool.lastInspectionDate = now;
                tool.inspectedBy = userInfo;
                tool.inspectedAt = now;

                if (!tool.inspectionHistory) tool.inspectionHistory = [];
                tool.inspectionHistory.push({
                    result: 'Fail',
                    action: 'Scrap',
                    validation: tool.validityPeriod,
                    expiryDate: tool.nextInspectionDueDate,
                    inspectedBy: userInfo,
                    inspectedAt: now,
                    notes: remarks.trim() || 'Failed Inspection - Moved to Scrap'
                });

                await tool.save();
            }

            const auditLog = new ToolAuditLog({
                user: userInfo,
                dateTime: now,
                action: 'Tool Inspection - Fail (Scrap)',
                store: tools[0]?.currentSite || tools[0]?.store,
                affectedToolsCount: tools.length,
                toolIds: targetToolIds,
                remarks: remarks ? `Inspection Fail: Moved to Scrap - ${remarks.trim()}` : `Inspection Fail: Moved to Scrap`
            });
            await auditLog.save();

            return {
                count: tools.length,
                result: 'Fail',
                action: 'Scrap',
                message: `${tools.length} tool(s) marked as Fail and moved directly to Scrap page`
            };
        }
    }
};

/**
 * [APP] getToolsByIds - Batch query tools by array of tool ObjectIds
 * Exclusively consumed by Mobile App (larsentoubro-app/src/features/tools/services/toolService.ts).
 */
const getToolsByIds = async (toolIds, actor = null) => {
    if (!Array.isArray(toolIds) || toolIds.length === 0) {
        return [];
    }
    const query = {
        _id: { $in: toolIds },
        $or: [
            { isDeleted: { $ne: true } },
            { isScrapped: true }
        ]
    };

    if (actor && actor.role !== 'Admin') {
        if (actor.role === 'Vendor') {
            const scope = await getVendorAssignedScope(actor);
            if (!scope.assignedToolObjectIds || scope.assignedToolObjectIds.length === 0) {
                return [];
            }
            const allowedSet = new Set(scope.assignedToolObjectIds.map(id => String(id)));
            const scopedIds = toolIds.filter(id => allowedSet.has(String(id)));
            if (scopedIds.length === 0) return [];
            query._id = { $in: scopedIds };
        } else {
            const storeIds = extractIdStrings(actor.stores || []);
            const projectIds = extractIdStrings(actor.projects || []);
            const scopeOr = [];
            if (storeIds.length > 0) {
                scopeOr.push({ currentSite: { $in: storeIds } }, { store: { $in: storeIds } });
            }
            if (projectIds.length > 0) {
                scopeOr.push({ project: { $in: projectIds } });
            }
            if (scopeOr.length === 0) return [];
            query.$and = [{ $or: scopeOr }];
        }
    }

    return Tool.find(query)
    .populate('project', 'name projectCode')
    .populate('currentSite', 'name location storeCode')
    .lean();
};

/**
 * [SHARED] getExpiringToolNotifications - Fetch tools that are already expired or expiring within 3 months (90 days)
 */
export const getExpiringToolNotifications = async (actor) => {
    const now = new Date();
    const threeMonthsAhead = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);

    const filter = {
        isDeleted: { $ne: true },
        isScrapped: { $ne: true },
        $or: [
            { nextInspectionDueDate: { $ne: null, $lte: threeMonthsAhead } },
            { status: 'Expired' }
        ]
    };

    if (actor && actor.role !== 'Admin') {
        if (actor.role === 'Vendor') {
            const scope = await getVendorAssignedScope(actor);
            if (!scope.assignedStoreIds || scope.assignedStoreIds.length === 0) {
                return [];
            }
            filter.currentSite = { $in: scope.assignedStoreIds };
        } else {
            const assignedStoreIds = extractIdStrings(actor.stores || []);
            const assignedProjectIds = extractIdStrings(actor.projects || []);
            if (assignedStoreIds.length === 0 && assignedProjectIds.length === 0) {
                return [];
            }
            if (assignedStoreIds.length > 0) {
                filter.currentSite = { $in: assignedStoreIds };
            } else {
                filter.project = { $in: assignedProjectIds };
            }
        }
    }

    const expiringTools = await Tool.find(filter)
        .select('toolId toolCode description status project currentSite nextInspectionDueDate validityPeriod createdAt')
        .populate('project', 'name projectCode')
        .populate('currentSite', 'name location storeCode')
        .sort({ nextInspectionDueDate: 1, createdAt: -1 })
        .lean();

    return expiringTools.map(t => {
        const dueDate = t.nextInspectionDueDate ? new Date(t.nextInspectionDueDate) : null;
        const diffMs = dueDate ? dueDate.getTime() - now.getTime() : -1;
        const isExpired = diffMs <= 0 || (t.status || '').toLowerCase() === 'expired';
        const daysRemaining = dueDate ? Math.ceil(diffMs / (1000 * 60 * 60 * 24)) : 0;
        const daysOverdue = isExpired ? Math.abs(daysRemaining) : 0;
        const hoursRemaining = dueDate ? Math.ceil(diffMs / (1000 * 60 * 60)) : 0;

        return {
            ...t,
            dueDate,
            diffMs,
            isExpired,
            isExpiringSoon: !isExpired && diffMs <= 90 * 24 * 60 * 60 * 1000,
            daysRemaining,
            daysOverdue,
            hoursRemaining
        };
    });
};

/**
 * Resolve compatible opposite-type tools (Type A <-> Type B) for a given tool
 * strictly scoped to the same store, excluding self, duplicates, and same-type tools.
 * Also applies actor RBAC scoping when an authenticated actor is provided.
 */
const getCompatiblePartMatches = async (tool, actor = null) => {
    const partInfo = resolveToolPartInfo(tool);
    if (!partInfo.partType || !partInfo.assemblyFamily) {
        return {
            partType: null,
            partDisplay: null,
            assemblyFamily: null,
            compatibleCount: 0,
            compatibleTools: []
        };
    }

    const targetType = getOppositePartType(partInfo.partType);
    const storeIdStr = extractToolStoreId(tool);
    if (!targetType || !storeIdStr) {
        return {
            partType: partInfo.partType,
            partDisplay: partInfo.partDisplay,
            assemblyFamily: partInfo.assemblyFamily,
            compatibleCount: 0,
            compatibleTools: []
        };
    }

    const isObjId = mongoose.Types.ObjectId.isValid(storeIdStr);
    const storeObj = isObjId ? new mongoose.Types.ObjectId(storeIdStr) : storeIdStr;

    const andConditions = [
        {
            $or: [
                { currentSite: storeObj },
                ...(isObjId ? [{ currentSite: storeIdStr }] : []),
                { store: storeObj },
                ...(isObjId ? [{ store: storeIdStr }] : [])
            ]
        },
        {
            isDeleted: { $ne: true },
            isScrapped: { $ne: true }
        }
    ];

    if (tool._id) {
        andConditions.push({ _id: { $ne: tool._id } });
    }
    if (tool.toolId) {
        andConditions.push({ toolId: { $ne: tool.toolId } });
    }

    const partOr = [
        { assemblyFamily: partInfo.assemblyFamily, partType: targetType }
    ];
    const legacyRegex = buildOppositePartDescriptionRegex(
        partInfo.baseDescription || tool.description,
        targetType
    );
    if (legacyRegex) {
        partOr.push({ description: { $regex: legacyRegex } });
    }
    andConditions.push({ $or: partOr });

    if (actor && actor.role && actor.role !== 'Admin') {
        if (actor.role === 'Vendor') {
            const scope = await getVendorAssignedScope(actor._id);
            const assignedIds = Array.isArray(scope?.assignedToolIds) ? scope.assignedToolIds : [];
            andConditions.push({ _id: { $in: assignedIds } });
        } else {
            const scopeFilter = buildUserStoreFilter(actor);
            if (Object.keys(scopeFilter).length > 0) {
                andConditions.push(scopeFilter);
            }
        }
    }

    const candidates = await Tool.find({ $and: andConditions })
        .select('_id toolId toolCode description partType assemblyFamily status serialNumber currentSite store isDeleted isScrapped')
        .lean();

    const compatibleTools = dedupeCompatiblePool(tool, candidates);

    return {
        partType: partInfo.partType,
        partDisplay: partInfo.partDisplay,
        assemblyFamily: partInfo.assemblyFamily,
        compatibleCount: compatibleTools.length,
        compatibleTools
    };
};

export const toolService = {
    // [SHARED] Store Inventory & Listing
    getToolsByStoreId,
    createToolInStore,
    getToolById,
    getCompatiblePartMatches,
    getToolFilterOptions,
    invalidateStoreStatusCache,
    getExpiringToolNotifications,

    // [APP] Mobile Batch Selection
    getToolsByIds,

    // [WEB] Web Excel Export
    exportToolsByStoreId,

    // [SHARED] Tool Lifecycle & Trash Operations
    updateToolById,
    deleteToolById,
    bulkDeleteTools,
    getDeletedTools,
    restoreToolById,
    bulkRestoreTools,
    permanentDeleteToolById,
    bulkPermanentDeleteTools,

    // [SHARED] Scrap, Print Status, Transfer & Inspection
    getScrappedTools,
    bulkScrapTools,
    markToolsAsPrinted,
    unmarkToolsAsPrinted,
    bulkEditTools,
    transferTools,
    inspectTools,
    syncToolIdReferences,
    computeToolExpiryDate,
    normalizeValidityPeriod
};
