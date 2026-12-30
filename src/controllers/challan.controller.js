import * as challanService from '../services/challan.service.js';
import * as challanPdfService from '../services/challanPdf.service.js';
import { extractIdStrings } from '../utils/security.util.js';

/**
 * [SHARED] & [APP] Challan Controller
 * Handles Delivery, Return, and Scrap Challans.
 * All core operations are [SHARED], except cancellation which is exclusively [APP].
 */

/**
 * [SHARED] createDeliveryChallan - Issue tools out to subcontractors via Delivery Challan (DC)
 */
export const createDeliveryChallan = async (req, res, next) => {
    try {
        if (req.user && req.user.role !== 'Admin' && req.user.hasInspectionAccess) {
            return res.status(403).json({
                success: false,
                message: 'Access denied: Users with Inspection access cannot create delivery challans.'
            });
        }
        const challan = await challanService.createDeliveryChallan(req.body, req.user || {});
        res.status(201).json({ success: true, data: challan, message: 'Delivery Challan created successfully' });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] createScrapDeliveryChallan - Issue scrapped tools via Scrap Delivery Challan (SDC)
 */
export const createScrapDeliveryChallan = async (req, res, next) => {
    try {
        if (req.user && req.user.role !== 'Admin' && req.user.hasInspectionAccess) {
            return res.status(403).json({
                success: false,
                message: 'Access denied: Users with Inspection access cannot create scrap delivery challans.'
            });
        }
        const challan = await challanService.createScrapDeliveryChallan(req.body, req.user || {});
        res.status(201).json({ success: true, data: challan, message: 'Scrap Delivery Challan created successfully' });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] createReturnChallan - Receive tools back into store inventory via Return Challan (RC)
 */
export const createReturnChallan = async (req, res, next) => {
    try {
        if (req.user && (req.user.role === 'Vendor' || (req.user.hasInspectionAccess && req.user.role !== 'Admin'))) {
            return res.status(403).json({
                success: false,
                message: 'Access denied: You do not have permission to create return challans.'
            });
        }
        const challan = await challanService.createReturnChallan(req.body, req.user || {});
        res.status(201).json({ success: true, data: challan, message: 'Return Challan created successfully' });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] getNextChallanNumber - Query upcoming sequential Challan number (e.g. DC-26-043)
 */
export const getNextChallanNumber = async (req, res, next) => {
    try {
        const type = req.query.type || 'Delivery';
        const challanNumber = await challanService.peekNextChallanNumber(type);
        res.status(200).json({ success: true, data: { challanNumber } });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] getChallans - Query challans list with status and vendor filtering
 */
export const getChallans = async (req, res, next) => {
    try {
        const queryParams = { ...req.query };
        delete queryParams.createdByUserId;
        delete queryParams.createdByEmail;
        if (req.user && req.user.role === 'Vendor') {
            queryParams.vendor = req.user._id ? req.user._id.toString() : (req.user.vendorCode || req.user.email);
        } else if (req.user && req.user.role !== 'Admin') {
            queryParams.createdByUserId = req.user._id ? req.user._id.toString() : (req.user.id || '');
            queryParams.createdByEmail = req.user.email || '';
        }
        const result = await challanService.getChallans(queryParams);
        res.status(200).json({ success: true, ...result });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] getChallanById - Get full challan details and tool items by ID
 */
const canAccessChallan = (challan, user) => {
    if (!user) return false;
    if (user.role === 'Admin') return true;
    if (user.role === 'Vendor') {
        const vendorId = String(user._id || user.id || '');
        const challanVendorId = String(challan.vendor?._id || challan.vendor || '');
        const userVendorCode = String(user.vendorCode || '').trim().toUpperCase();
        const challanVendorCode = String(challan.vendorCode || challan.vendor?.vendorCode || '').trim().toUpperCase();
        return (vendorId && challanVendorId === vendorId) || (userVendorCode && challanVendorCode === userVendorCode);
    }
    const userStoreIds = extractIdStrings(user.stores || []);
    const userProjectIds = extractIdStrings(user.projects || []);
    const challanStoreIds = [
        challan.store?._id || challan.store,
        challan.sourceStore?._id || challan.sourceStore,
        challan.destinationStore?._id || challan.destinationStore
    ].filter(Boolean).map(String);
    const challanProjId = String(challan.project?._id || challan.project || '');

    if (userStoreIds.length > 0 && challanStoreIds.some((sid) => userStoreIds.includes(sid))) {
        return true;
    }
    if (userProjectIds.length > 0 && challanProjId && userProjectIds.includes(challanProjId)) {
        return true;
    }
    if (challan.createdBy?._id && String(challan.createdBy._id) === String(user._id || user.id || '')) {
        return true;
    }
    return false;
};

export const getChallanById = async (req, res, next) => {
    try {
        const challan = await challanService.getChallanById(req.params.id);
        if (!canAccessChallan(challan, req.user)) {
            return res.status(403).json({ success: false, message: 'Access denied. You do not have access to this challan.' });
        }
        res.status(200).json({ success: true, data: challan });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] updateDeliveryChallan - Modify non-finalized delivery challan properties
 */
export const updateDeliveryChallan = async (req, res, next) => {
    try {
        if (req.user && (req.user.role === 'Vendor' || req.user.hasInspectionAccess && req.user.role !== 'Admin')) {
            return res.status(403).json({ success: false, message: 'Access denied. You cannot modify delivery challans.' });
        }
        const existing = await challanService.getChallanById(req.params.id);
        if (!canAccessChallan(existing, req.user)) {
            return res.status(403).json({ success: false, message: 'Access denied. You do not have access to this challan.' });
        }
        const challan = await challanService.updateDeliveryChallan(req.params.id, req.body, req.user || {});
        res.status(200).json({ success: true, data: challan, message: 'Delivery Challan updated successfully' });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] logPdfDownload - Record PDF download event in challan history
 */
export const logPdfDownload = async (req, res, next) => {
    try {
        const { referenceNumber, details } = req.body;
        if (!referenceNumber || typeof referenceNumber !== 'string' || !referenceNumber.trim()) {
            return res.status(400).json({ success: false, message: 'Valid challan reference number is required' });
        }
        const challan = await challanService.getChallanByNumber(referenceNumber);
        if (!challan) {
            return res.status(404).json({ success: false, message: 'Challan not found' });
        }
        if (!canAccessChallan(challan, req.user)) {
            return res.status(403).json({ success: false, message: 'Access denied. You do not have access to this challan.' });
        }
        await challanService.logPdfDownload(challan.challanNumber, req.user || {}, details);
        res.status(200).json({ success: true, message: 'PDF download logged' });
    } catch (error) {
        next(error);
    }
};

/**
 * [APP] cancelDeliveryChallan - Cancel active DC and revert tool statuses to Available
 * Exclusively consumed by Mobile App challan action menu (larsentoubro-app/src/features/challans/services/challanService.ts).
 */
export const cancelDeliveryChallan = async (req, res, next) => {
    try {
        if (req.user && (req.user.role === 'Vendor' || (req.user.hasInspectionAccess && req.user.role !== 'Admin'))) {
            return res.status(403).json({ success: false, message: 'Access denied. You cannot cancel delivery challans.' });
        }
        const existing = await challanService.getChallanById(req.params.id);
        if (!canAccessChallan(existing, req.user)) {
            return res.status(403).json({ success: false, message: 'Access denied. You do not have access to this challan.' });
        }
        const { reason } = req.body;
        const challan = await challanService.cancelDeliveryChallan(req.params.id, reason, req.user || {});
        res.status(200).json({ success: true, data: challan, message: 'Delivery Challan cancelled successfully and tools reverted to Available' });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] downloadChallanPdf - Stream formatted Delivery / Return Challan PDF
 */
export const downloadChallanPdf = async (req, res, next) => {
    try {
        const challan = await challanService.getChallanById(req.params.id);
        if (!challan) {
            return res.status(404).json({ success: false, message: 'Challan not found' });
        }
        if (!canAccessChallan(challan, req.user)) {
            return res.status(403).json({ success: false, message: 'Access denied. You do not have access to this challan.' });
        }

        const safeNumber = String(challan.challanNumber || challan._id || 'Challan').replace(/[/\\?%*:|"<>]/g, '-');
        const filename = `${safeNumber}.pdf`;

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

        await challanPdfService.streamChallanPdf(challan, res);

        // Record audit download log in background
        challanService.logPdfDownload(challan.challanNumber || challan._id, req.user || {}, 'Downloaded Official Challan PDF').catch(() => {});
    } catch (error) {
        next(error);
    }
};

