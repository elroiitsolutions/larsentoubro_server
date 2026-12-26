import mongoose from 'mongoose';
import { toolService } from '../services/tool.service.js';
import { getVendorAssignedScope } from '../utils/vendorScope.js';
import { escapeRegex, extractIdStrings } from '../utils/security.util.js';
import { Tool } from '../models/tool.model.js';
import { startDeleteJob, addDeleteJobListener, removeDeleteJobListener, getDeleteJob } from '../services/deleteWorker.service.js';

/**
 * [SHARED], [WEB] & [APP] Tool Inventory Controller
 * Handles tool inventory operations, QR lookup, lifecycle, and bulk management.
 * - [SHARED]: Core tool CRUD, QR validity lookup, trash, scrap, inspection, print status, transfer.
 * - [WEB]: exportToolsByStoreId (Excel catalog export).
 * - [APP]: getToolsByIds (Batch retrieval by ID array).
 */

/**
 * [SHARED] lookupToolValidity - Fast tool lookup and validity status check by QR code or ID
 * Used by Mobile camera scanner and Web validity lookup modal.
 */
export const lookupToolValidity = async (req, res, next) => {
    try {
        const rawCode = (req.query.code || req.query.toolId || req.query.qrCode || req.body.code || '').trim();
        const storeId = req.query.storeId || req.body.storeId;
        const projectId = req.query.projectId || req.body.projectId;

        if (!rawCode) {
            return res.status(400).json({
                success: false,
                message: 'QR Code or Tool ID parameter is required.'
            });
        }

        // Extract identifier if full URL was passed
        let cleanedCode = rawCode;
        if (rawCode.includes('/vt/')) {
            cleanedCode = rawCode.split('/vt/').pop()?.split('?')[0] || rawCode;
        } else if (rawCode.includes('/')) {
            cleanedCode = rawCode.split('/').pop()?.split('?')[0] || rawCode;
        }
        try {
            cleanedCode = decodeURIComponent(cleanedCode).trim();
        } catch {
            return res.status(400).json({ success: false, message: 'Invalid encoded tool identifier.' });
        }

        const escapedCode = escapeRegex(cleanedCode);
        if (!escapedCode) {
            return res.status(400).json({ success: false, message: 'Invalid tool identifier.' });
        }
        const searchConditions = [
            { toolId: { $regex: `^${escapedCode}$`, $options: 'i' } },
            { toolCode: { $regex: `^${escapedCode}$`, $options: 'i' } },
            { toolId: { $regex: `${escapedCode}$`, $options: 'i' } },
            { toolCode: { $regex: `${escapedCode}$`, $options: 'i' } },
            { qrLink: { $regex: `/vt/${escapedCode}(\\?.*)?$`, $options: 'i' } }
        ];

        const numVal = parseInt(cleanedCode, 10);
        if (!isNaN(numVal) && numVal > 0 && /^\d+$/.test(cleanedCode)) {
            searchConditions.push({ serialNumber: numVal });
            searchConditions.push({ originalSerialNumber: numVal });
        }

        if (mongoose.Types.ObjectId.isValid(cleanedCode)) {
            searchConditions.push({ _id: cleanedCode });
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

        const candidates = await Tool.find({ $and: andConditions })
        .populate('project', 'name code')
        .populate('currentSite', 'name siteName code');

        let tool = null;
        if (candidates && candidates.length > 0) {
            const lowerCode = cleanedCode.toLowerCase();
            tool = candidates.find(t => 
                (t.toolId && t.toolId.toLowerCase() === lowerCode) || 
                (t.toolCode && t.toolCode.toLowerCase() === lowerCode)
            ) || candidates.find(t => 
                (t.toolId && t.toolId.toLowerCase().endsWith(lowerCode)) || 
                (t.toolCode && t.toolCode.toLowerCase().endsWith(lowerCode))
            ) || (!isNaN(numVal) ? candidates.find(t => t.serialNumber === numVal || t.originalSerialNumber === numVal) : null) || candidates[0];
        }

        if (!tool) {
            return res.status(404).json({
                success: false,
                status: 'NOT_FOUND',
                message: 'Invalid QR code or Tool Not Found.'
            });
        }

        // Compute Expiry Date & Validity Status on Server-Side
        const validityInfo = computeToolValidityAndStatus(tool);

        const projectVal = tool.project?.name || tool.project?.code || 'N/A';
        const storeVal = tool.currentSite?.name || tool.currentSite?.siteName || tool.currentSite?.code || 'N/A';

        // Return Sanitized Tool Details ONLY (Prevent exposure of sensitive internal fields)
        const partMeta = await toolService.getCompatiblePartMatches(tool, null);

        return res.status(200).json({
            success: true,
            data: {
                toolId: tool.toolId || tool.toolCode || String(tool._id),
                description: tool.description || 'Tool',
                project: projectVal,
                store: storeVal,
                expiryDate: validityInfo.expiryDateFormatted,
                validityStatus: validityInfo.validityStatus,
                validityLabel: validityInfo.validityLabel,
                isValid: validityInfo.isValid,
                status: tool.status || 'Available',
                partType: partMeta.partType,
                partDisplay: partMeta.partDisplay,
                assemblyFamily: partMeta.assemblyFamily,
                compatibleCount: partMeta.compatibleCount
            }
        });
    } catch (error) {
        next(error);
    }
};

const verifyStoreAccess = (req, storeId) => {
    if (!storeId || storeId === 'all') {
        return true;
    }
    if (req.user && req.user.role !== 'Admin' && req.user.role !== 'Vendor') {
        const assignedStoreIds = (req.user.stores || []).map(s => {
            if (!s) return '';
            if (typeof s === 'object' && s._id) return s._id.toString();
            return s.toString();
        });
        if (!assignedStoreIds.includes(storeId.toString())) {
            return false;
        }
    }
    return true;
};

/**
 * [SHARED] getToolsByStoreId - List store tools with filters, pagination, search, and statusCounts
 */
export const getToolsByStoreId = async (req, res, next) => {
    try {
        const storeId = req.params.storeId || req.query.storeId || 'all';
        const queryParams = { ...req.query };

        if (req.user && req.user.role === 'Vendor') {
            const scope = await getVendorAssignedScope(req.user);
            if (storeId !== 'all' && !scope.assignedStoreIds.includes(storeId.toString())) {
                return res.status(403).json({ success: false, message: 'Access denied. You do not have Delivery Challan assignments for this store.' });
            }
            queryParams.assignedToolIds = scope.assignedToolObjectIds;
            if (storeId === 'all') {
                queryParams.userStores = scope.assignedStoreIds;
            }
        } else if (!verifyStoreAccess(req, storeId)) {
            return res.status(403).json({ success: false, message: 'Access denied. You are not assigned to this store.' });
        } else if (storeId === 'all' && req.user && req.user.role !== 'Admin') {
            queryParams.userStores = extractIdStrings(req.user.stores || []);
            queryParams.userProjects = extractIdStrings(req.user.projects || []);
        }

        const result = await toolService.getToolsByStoreId(storeId, queryParams);
        res.status(200).json({ success: true, ...result });
    } catch (error) {
        next(error);
    }
};

/**
 * [APP] getToolsByIds - Batch retrieve tool records by array of tool IDs
 * Exclusively consumed by Mobile App (larsentoubro-app/src/features/tools/services/toolService.ts).
 */
export const getToolsByIds = async (req, res, next) => {
    try {
        const { toolIds } = req.body;
        const tools = await toolService.getToolsByIds(toolIds, req.user);
        res.status(200).json({ success: true, data: tools });
    } catch (error) {
        next(error);
    }
};

/**
 * [WEB] exportToolsByStoreId - Export store tool registry to Excel or CSV
 * Exclusively consumed by Web application store management view.
 */
export const exportToolsByStoreId = async (req, res, next) => {
    try {
        const storeId = req.params.storeId || req.query.storeId || 'all';
        const queryParams = { ...req.query };

        if (req.user && req.user.role === 'Vendor') {
            const scope = await getVendorAssignedScope(req.user);
            if (storeId !== 'all' && !scope.assignedStoreIds.includes(storeId.toString())) {
                return res.status(403).json({ success: false, message: 'Access denied. You do not have Delivery Challan assignments for this store.' });
            }
            queryParams.assignedToolIds = scope.assignedToolObjectIds;
            if (storeId === 'all') {
                queryParams.userStores = scope.assignedStoreIds;
            }
        } else if (!verifyStoreAccess(req, storeId)) {
            return res.status(403).json({ success: false, message: 'Access denied. You are not assigned to this store.' });
        } else if (storeId === 'all' && req.user && req.user.role !== 'Admin') {
            queryParams.userStores = extractIdStrings(req.user.stores || []);
            queryParams.userProjects = extractIdStrings(req.user.projects || []);
        }

        const { exportType = 'excel' } = req.query;
        const buffer = await toolService.exportToolsByStoreId(storeId, queryParams);
        
        if (exportType === 'csv') {
            res.setHeader('Content-Disposition', 'attachment; filename="tools_export.csv"');
            res.setHeader('Content-Type', 'text/csv');
        } else {
            res.setHeader('Content-Disposition', 'attachment; filename="tools_export.xlsx"');
            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        }
        
        res.send(buffer);
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] createToolInStore - Add single tool item to store inventory
 */
export const createToolInStore = async (req, res, next) => {
    try {
        if (req.user && (req.user.role === 'Vendor' || (req.user.role !== 'Admin' && req.user.hasInspectionAccess))) {
            return res.status(403).json({ success: false, message: 'Access denied. You do not have permission to create tools.' });
        }
        const { storeId } = req.params;
        if (req.user && req.user.role !== 'Admin' && (!storeId || storeId === 'all')) {
            return res.status(403).json({ success: false, message: 'Access denied. A specific assigned store is required.' });
        }
        if (!verifyStoreAccess(req, storeId)) {
            return res.status(403).json({ success: false, message: 'Access denied. You are not assigned to this store.' });
        }
        // Enforce storeId from URL param so non-admin users cannot override store/currentSite via req.body
        const basePayload = storeId && storeId !== 'all'
            ? { ...req.body, storeId, currentSite: storeId, store: storeId }
            : { ...req.body };
        if (req.user && !basePayload.createdBy) {
            basePayload.createdBy = {
                _id: req.user._id || null,
                name: req.user.name || req.user.username || 'System User',
                email: req.user.email || ''
            };
        }
        const result = await toolService.createToolInStore(basePayload);
        res.status(201).json({ success: true, data: result });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] updateToolById - Modify master record of a single tool
 */
export const updateToolById = async (req, res, next) => {
    try {
        if (req.user && req.user.role === 'Vendor') {
            return res.status(403).json({ success: false, message: 'Access denied. Vendors cannot modify tool master records.' });
        }
        const { toolId } = req.params;
        const result = await toolService.updateToolById(toolId, req.body);
        res.status(200).json({ success: true, data: result });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] deleteToolById - Soft-delete single tool to trash
 */
export const deleteToolById = async (req, res, next) => {
    try {
        if (!req.user || req.user.role !== 'Admin') {
            return res.status(403).json({ success: false, message: 'Access denied. Only Admins can delete tools.' });
        }
        const { toolId } = req.params;
        if (toolId === 'bulk-delete') {
            return bulkDeleteTools(req, res, next);
        }

        const isAsync = req.query.async === 'true' || req.body?.async === true;
        if (isAsync) {
            const storeId = req.query.storeId || req.body?.storeId;
            const job = await startDeleteJob({
                toolIds: [toolId],
                storeId,
                user: req.user
            });
            return res.status(202).json({
                success: true,
                message: 'Delete job initiated',
                data: { jobId: job.id, totalCount: 1 }
            });
        }

        const result = await toolService.deleteToolById(toolId, req.user);
        res.status(200).json({ success: true, message: 'Tool moved to Trash', data: result });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] bulkDeleteTools - Soft-delete multiple selected tools to trash
 */
export const bulkDeleteTools = async (req, res, next) => {
    try {
        if (!req.user || req.user.role !== 'Admin') {
            return res.status(403).json({ success: false, message: 'Access denied. Only Admins can delete tools.' });
        }
        const { storeId } = req.params;
        if (storeId && !verifyStoreAccess(req, storeId)) {
            return res.status(403).json({ success: false, message: 'Access denied. You are not assigned to this store.' });
        }
        const { toolIds, async: isAsync } = req.body;
        if (!Array.isArray(toolIds) || toolIds.length === 0) {
            return res.status(400).json({ success: false, message: 'toolIds array is required' });
        }

        if (isAsync) {
            const job = await startDeleteJob({
                toolIds,
                storeId,
                user: req.user
            });
            return res.status(202).json({
                success: true,
                message: 'Bulk delete job initiated',
                data: { jobId: job.id, totalCount: toolIds.length }
            });
        }

        const result = await toolService.bulkDeleteTools({
            storeId,
            toolIds,
            user: req.user
        });
        res.status(200).json({ success: true, message: `Successfully deleted ${result.count} tools`, data: result });
    } catch (error) {
        next(error);
    }
};

/**
 * [WEB] streamDeleteJobProgress - Stream real-time delete & re-sequence progress via SSE
 */
export const streamDeleteJobProgress = async (req, res, next) => {
    try {
        const { jobId } = req.params;
        const job = getDeleteJob(jobId);

        if (!job) {
            return res.status(404).json({ success: false, message: 'Delete job not found or expired' });
        }

        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();

        // If job is already complete or failed, send final state and end
        if (job.status === 'completed' || job.status === 'failed') {
            res.write(`data: ${JSON.stringify(job)}\n\n`);
            res.end();
            return;
        }

        // Send current progress snapshot
        res.write(`data: ${JSON.stringify(job)}\n\n`);

        // Register listener
        addDeleteJobListener(jobId, res);

        req.on('close', () => {
            removeDeleteJobListener(jobId, res);
        });
    } catch (error) {
        next(error);
    }
};

/**
 * [WEB] getDeleteJobStatus - Get status of a delete job (polling fallback)
 */
export const getDeleteJobStatus = async (req, res, next) => {
    try {
        const { jobId } = req.params;
        const job = getDeleteJob(jobId);

        if (!job) {
            return res.status(404).json({ success: false, message: 'Delete job not found or expired' });
        }

        res.status(200).json({ success: true, data: job });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] getDeletedTools - List soft-deleted tools in trash
 */
export const getDeletedTools = async (req, res, next) => {
    try {
        if (req.user && req.user.role === 'Vendor') {
            return res.status(403).json({ success: false, message: 'Access denied.' });
        }
        const result = await toolService.getDeletedTools(req.query, req.user);
        res.status(200).json({ success: true, ...result });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] getScrappedTools - List scrapped tools register
 */
export const getScrappedTools = async (req, res, next) => {
    try {
        if (req.user && req.user.role === 'Vendor') {
            return res.status(403).json({ success: false, message: 'Access denied.' });
        }
        const result = await toolService.getScrappedTools(req.query, req.user);
        res.status(200).json({ success: true, ...result });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] bulkScrapTools - Mark tools directly as scrapped
 */
export const bulkScrapTools = async (req, res, next) => {
    try {
        if (req.user && req.user.role === 'Vendor') {
            return res.status(403).json({ success: false, message: 'Access denied. Vendors cannot scrap tools.' });
        }
        if (req.user && req.user.role !== 'Admin' && req.user.hasInspectionAccess) {
            return res.status(403).json({
                success: false,
                message: 'Access denied: Users with Inspection access cannot scrap tools directly. Please use the Inspection workflow.'
            });
        }
        const { toolIds, reason } = req.body;
        if (!Array.isArray(toolIds) || toolIds.length === 0) {
            return res.status(400).json({ success: false, message: 'Specific tool IDs must be selected to scrap' });
        }
        const result = await toolService.bulkScrapTools({
            toolIds,
            reason,
            user: req.user
        });
        res.status(200).json({ success: true, message: result.message, count: result.count, data: result });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] markToolsAsPrinted - Update tool print status to true
 */
export const markToolsAsPrinted = async (req, res, next) => {
    try {
        if (req.user && req.user.role === 'Vendor') {
            return res.status(403).json({ success: false, message: 'Access denied. Vendors cannot modify print status.' });
        }
        if (req.user && req.user.role !== 'Admin' && req.user.hasInspectionAccess) {
            return res.status(403).json({
                success: false,
                message: 'Access denied: Users with Inspection access cannot mark tools as printed.'
            });
        }
        const { toolIds } = req.body;
        const result = await toolService.markToolsAsPrinted({
            toolIds,
            user: req.user
        });
        res.status(200).json({ success: true, message: `Successfully marked ${result.count} tools as Printed`, data: result });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] unmarkToolsAsPrinted - Revert tool print status to false
 */
export const unmarkToolsAsPrinted = async (req, res, next) => {
    try {
        if (req.user && req.user.role === 'Vendor') {
            return res.status(403).json({ success: false, message: 'Access denied. Vendors cannot modify print status.' });
        }
        if (req.user && req.user.role !== 'Admin' && req.user.hasInspectionAccess) {
            return res.status(403).json({
                success: false,
                message: 'Access denied: Users with Inspection access cannot unmark tools as printed.'
            });
        }
        const { toolIds } = req.body;
        const result = await toolService.unmarkToolsAsPrinted({
            toolIds,
            user: req.user
        });
        res.status(200).json({ success: true, message: `Successfully unmarked ${result.count} tools as Printed`, data: result });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] restoreToolById - Restore single soft-deleted tool from trash
 */
export const restoreToolById = async (req, res, next) => {
    try {
        const { toolId } = req.params;
        if (toolId === 'bulk-restore') {
            return bulkRestoreTools(req, res, next);
        }
        const result = await toolService.restoreToolById(toolId, req.user);
        res.status(200).json({ success: true, message: 'Tool restored successfully', data: result });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] bulkRestoreTools - Restore multiple soft-deleted tools from trash
 */
export const bulkRestoreTools = async (req, res, next) => {
    try {
        const { toolIds } = req.body;
        const result = await toolService.bulkRestoreTools({
            toolIds,
            user: req.user
        });
        res.status(200).json({ success: true, message: `Successfully restored ${result.count} tools`, data: result });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] permanentDeleteToolById - Permanently remove single tool from database
 */
export const permanentDeleteToolById = async (req, res, next) => {
    try {
        const { toolId } = req.params;
        if (toolId === 'bulk-permanent-delete') {
            return bulkPermanentDeleteTools(req, res, next);
        }
        const result = await toolService.permanentDeleteToolById(toolId, req.user);
        res.status(200).json({ success: true, message: 'Tool permanently deleted', data: result });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] bulkPermanentDeleteTools - Permanently purge multiple tools from database
 */
export const bulkPermanentDeleteTools = async (req, res, next) => {
    try {
        const { toolIds } = req.body;
        const result = await toolService.bulkPermanentDeleteTools({
            toolIds,
            user: req.user
        });
        res.status(200).json({ success: true, message: `Successfully permanently deleted ${result.count} tools`, data: result });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] getToolById - Fetch comprehensive tool details, lifecycle history, and validity
 */
export const getToolById = async (req, res, next) => {
    try {
        let toolId;
        try {
            toolId = decodeURIComponent(req.params.toolId);
        } catch {
            return res.status(400).json({ success: false, message: 'Invalid encoded tool ID.' });
        }

        const storeId = req.query.storeId || req.params.storeId;
        const projectId = req.query.projectId;

        const result = await toolService.getToolById(toolId, storeId, projectId);
        if (!result) {
            return res.status(404).json({ success: false, message: 'Tool not found' });
        }

        // Strict authorization check for Vendor logins
        if (req.user && req.user.role === 'Vendor') {
            const scope = await getVendorAssignedScope(req.user);
            const targetIdStr = result._id.toString();
            const targetToolIdCode = result.toolId || '';

            const isAssigned = scope.assignedToolIds.includes(targetIdStr) ||
                               scope.assignedToolIds.includes(targetToolIdCode);

            if (!isAssigned) {
                return res.status(403).json({
                    success: false,
                    message: 'Access denied. This tool is not assigned to your vendor account via Delivery Challan.'
                });
            }
        } else if (req.user && req.user.role !== 'Admin') {
            const userStoreIds = extractIdStrings(req.user.stores || []);
            const userProjIds = extractIdStrings(req.user.projects || []);
            const toolStoreIds = [
                result.currentSite?._id || result.currentSite,
                result.store?._id || result.store
            ].filter(Boolean).map(String);
            const toolProjId = String(result.project?._id || result.project || '');
            const matchesStore = userStoreIds.length > 0 && toolStoreIds.some((id) => userStoreIds.includes(id));
            const matchesProj = userProjIds.length > 0 && toolProjId && userProjIds.includes(toolProjId);
            if (!matchesStore && !matchesProj) {
                return res.status(403).json({
                    success: false,
                    message: 'Access denied. This tool is outside your assigned stores or projects.'
                });
            }
        }

        const partMeta = await toolService.getCompatiblePartMatches(result, req.user);

        res.status(200).json({
            success: true,
            data: {
                ...result,
                partType: partMeta.partType,
                partDisplay: partMeta.partDisplay,
                assemblyFamily: partMeta.assemblyFamily,
                compatibleCount: partMeta.compatibleCount,
                compatibleTools: partMeta.compatibleTools
            }
        });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] getToolFilterOptions - Retrieve distinct dropdown values for store tools filter modal
 */
export const getToolFilterOptions = async (req, res, next) => {
    try {
        const storeId = req.params.storeId || req.query.storeId || 'all';
        const scopeParams = {};
        if (req.user && req.user.role === 'Vendor') {
            const scope = await getVendorAssignedScope(req.user);
            if (storeId !== 'all' && !scope.assignedStoreIds.includes(storeId.toString())) {
                return res.status(403).json({ success: false, message: 'Access denied. You do not have Delivery Challan assignments for this store.' });
            }
            scopeParams.assignedToolIds = scope.assignedToolObjectIds;
        } else if (!verifyStoreAccess(req, storeId)) {
            return res.status(403).json({ success: false, message: 'Access denied. You are not assigned to this store.' });
        }
        const options = await toolService.getToolFilterOptions(storeId, req.user, scopeParams);
        res.status(200).json({ success: true, data: options });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] bulkEditTools - Apply bulk updates across multiple tools
 */
export const bulkEditTools = async (req, res, next) => {
    try {
        if (req.user && req.user.role === 'Vendor') {
            return res.status(403).json({ success: false, message: 'Access denied. Vendors cannot bulk edit tools.' });
        }
        const { storeId } = req.params;
        if (storeId && !verifyStoreAccess(req, storeId)) {
            return res.status(403).json({ success: false, message: 'Access denied. You are not assigned to this store.' });
        }
        const { toolIds, filterCriteria, updates } = req.body;
        const result = await toolService.bulkEditTools({
            storeId,
            toolIds,
            filterCriteria,
            updates,
            user: req.user
        });
        res.status(200).json({ success: true, message: `Successfully updated ${result.count} tools`, data: result });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] transferTools - Inter-store transfer of selected tools
 */
export const transferTools = async (req, res, next) => {
    try {
        if (req.user && req.user.role === 'Vendor') {
            return res.status(403).json({ success: false, message: 'Access denied. Vendors cannot transfer store tools.' });
        }
        if (req.user && req.user.role !== 'Admin' && req.user.hasInspectionAccess) {
            return res.status(403).json({
                success: false,
                message: 'Access denied: Users with Inspection access cannot transfer tools.'
            });
        }
        const { sourceStoreId, destinationStoreId, toolIds, remarks } = req.body;
        const sourceId = req.params.storeId || sourceStoreId;

        if (!sourceId || !destinationStoreId) {
            return res.status(400).json({ success: false, message: 'Source store and destination store are required.' });
        }

        if (sourceId && !verifyStoreAccess(req, sourceId)) {
            return res.status(403).json({ success: false, message: 'Access denied. You are not assigned to the source store.' });
        }

        if (destinationStoreId && !verifyStoreAccess(req, destinationStoreId)) {
            return res.status(403).json({ success: false, message: 'Access denied. You are not assigned to the destination store.' });
        }

        const result = await toolService.transferTools({
            sourceStoreId: sourceId,
            destinationStoreId,
            toolIds,
            remarks,
            user: req.user
        });

        res.status(200).json({
            success: true,
            message: `Successfully transferred ${result.count} tools from ${result.sourceStore.name} to ${result.destinationStore.name}`,
            data: result,
            challan: result.challan
        });
    } catch (error) {
        next(error);
    }
};

export const parseFlexibleDate = (raw) => {
    if (!raw) return null;
    if (raw instanceof Date) {
        return isNaN(raw.getTime()) ? null : raw;
    }

    let str = String(raw).trim();
    if (!str || str === 'N/A' || str === '-' || str.toLowerCase() === 'null' || str.toLowerCase() === 'undefined') {
        return null;
    }

    // Check numeric Excel serial number (e.g. 46165)
    if (!isNaN(Number(str)) && Number(str) > 30000 && Number(str) < 100000 && !str.includes('/') && !str.includes('-')) {
        const excelEpoch = new Date(Date.UTC(1899, 11, 30));
        const dateObj = new Date(excelEpoch.getTime() + Number(str) * 86400000);
        if (!isNaN(dateObj.getTime())) {
            return dateObj;
        }
    }

    // Handle string with Excel serial number in year slot e.g. "1/1/46165"
    if (str.includes('/')) {
        const parts = str.split('/');
        if (parts.length === 3) {
            const yearNum = Number(parts[2]);
            if (!isNaN(yearNum) && yearNum > 30000 && yearNum < 100000) {
                const excelEpoch = new Date(Date.UTC(1899, 11, 30));
                const dateObj = new Date(excelEpoch.getTime() + yearNum * 86400000);
                if (!isNaN(dateObj.getTime())) {
                    return dateObj;
                }
            }
        }
    }

    // Standard ISO format (e.g. "2024-05-15T00:00:00.000Z" or "2024-05-15")
    if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
        const parsed = new Date(str);
        if (!isNaN(parsed.getTime())) {
            return parsed;
        }
    }

    // Split on delimiters /, -, .
    const parts = str.split(/[\/\-\.]/);
    if (parts.length === 3) {
        let p0 = parseInt(parts[0], 10);
        let p1 = parseInt(parts[1], 10);
        let p2 = parseInt(parts[2], 10);

        if (!isNaN(p0) && !isNaN(p1) && !isNaN(p2)) {
            // YYYY-MM-DD
            if (p0 >= 1970 && p0 <= 2100) {
                const d = new Date(p0, p1 - 1, p2);
                if (!isNaN(d.getTime())) return d;
            }
            // DD/MM/YYYY or MM/DD/YYYY
            if (p2 >= 1970 && p2 <= 2100) {
                if (p0 > 12) {
                    // p0 is Day, p1 is Month
                    const d = new Date(p2, p1 - 1, p0);
                    if (!isNaN(d.getTime())) return d;
                }
                if (p1 > 12) {
                    // p1 is Day, p0 is Month
                    const d = new Date(p2, p0 - 1, p1);
                    if (!isNaN(d.getTime())) return d;
                }
                // Default DD/MM/YYYY
                const d = new Date(p2, p1 - 1, p0);
                if (!isNaN(d.getTime())) return d;
            }
        }
    }

    // General fallback Date parse
    const fallback = new Date(str);
    if (!isNaN(fallback.getTime())) {
        const y = fallback.getFullYear();
        if (y >= 1970 && y <= 2100) {
            return fallback;
        }
    }

    return null;
};

export const computeToolValidityAndStatus = (tool) => {
    if (!tool) {
        return {
            validityStatus: 'INVALID_EXPIRY',
            validityLabel: 'No Expiry Date',
            isValid: false,
            expiryDateFormatted: 'Date Missing or Unconfigured'
        };
    }

    // 1. Check explicit nextInspectionDueDate
    let expiryDateObj = parseFlexibleDate(tool.nextInspectionDueDate || tool.customFields?.nextInspectionDueDate);

    // 2. Resolve start date (validationStartDate -> dateOfSupply -> createdAt)
    let startDateObj = parseFlexibleDate(tool.validationStartDate || tool.customFields?.validationStartDate);
    if (!startDateObj) {
        startDateObj = parseFlexibleDate(tool.dateOfSupply || tool.customFields?.dateOfSupply);
    }
    if (!startDateObj && tool.createdAt) {
        startDateObj = parseFlexibleDate(tool.createdAt);
    }

    // 3. Resolve validation period (1 Year or 3 Years)
    let rawValidity = tool.validityPeriod || tool.validation || tool.customFields?.validation || tool.customFields?.validityPeriod;
    if (typeof rawValidity === 'string') rawValidity = rawValidity.trim();

    let years = null;
    if (rawValidity && rawValidity !== 'N/A' && rawValidity !== '-' && rawValidity !== '') {
        const yearsMatch = String(rawValidity).match(/(\d+)/);
        if (yearsMatch) {
            years = parseInt(yearsMatch[1], 10);
        }
    }

    if (years === null) {
        const purchaserStr = String(tool.purchaserName || tool.customFields?.purchaserName || '').trim().toLowerCase();
        if (purchaserStr === 'third party inspection' || purchaserStr.includes('third party inspection')) {
            years = 1;
        } else {
            years = 3;
        }
    }

    if (!expiryDateObj && startDateObj && years) {
        const computed = new Date(startDateObj);
        computed.setFullYear(computed.getFullYear() + years);
        expiryDateObj = computed;
    }

    if (!expiryDateObj) {
        return {
            validityStatus: 'INVALID_EXPIRY',
            validityLabel: 'No Expiry Date',
            isValid: false,
            expiryDateFormatted: 'Date Missing or Unconfigured'
        };
    }

    const yyyy = expiryDateObj.getFullYear();
    const mm = String(expiryDateObj.getMonth() + 1).padStart(2, '0');
    const dd = String(expiryDateObj.getDate()).padStart(2, '0');
    const expiryDateFormatted = `${mm}/${dd}/${yyyy}`;

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const checkDate = new Date(expiryDateObj);
    checkDate.setHours(0, 0, 0, 0);

    if (checkDate >= today) {
        return {
            validityStatus: 'VALID',
            validityLabel: 'Valid',
            isValid: true,
            expiryDateFormatted
        };
    } else {
        return {
            validityStatus: 'EXPIRED',
            validityLabel: 'Expired',
            isValid: false,
            expiryDateFormatted
        };
    }
};

/**
 * [SHARED] inspectTools - Apply inspection records, update validity period and certification
 */
export const inspectTools = async (req, res, next) => {
    try {
        const { toolIds, result, action, validation, remarks } = req.body;
        const inspectRes = await toolService.inspectTools({
            toolIds,
            result,
            action,
            validation,
            remarks,
            user: req.user
        });
        res.status(200).json({
            success: true,
            message: inspectRes.message,
            data: inspectRes
        });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] getExpiringToolNotifications - Fetch expired tools and tools expiring within 3 months
 */
export const getExpiringToolNotifications = async (req, res, next) => {
    try {
        const data = await toolService.getExpiringToolNotifications(req.user);
        return res.status(200).json({
            success: true,
            data
        });
    } catch (error) {
        next(error);
    }
};



