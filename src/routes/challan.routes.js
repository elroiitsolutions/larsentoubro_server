import { Router } from 'express';
import * as challanController from '../controllers/challan.controller.js';
import { authenticate, requirePagePermission, restrictInspectionUser } from '../middleware/auth.middleware.js';

const router = Router();

router.use(authenticate);

// Read access requires /challans page permission OR Vendor role (strictly scoped to own challans in controller)
const requireChallanReadAccess = (req, res, next) => {
    if (req.user && req.user.role === 'Vendor') {
        return next();
    }
    return requirePagePermission('/challans')(req, res, next);
};

// Write access requires /challans page permission and explicitly excludes Vendor & Inspection users
const requireChallanWriteAccess = (req, res, next) => {
    if (req.user && req.user.role === 'Vendor') {
        return res.status(403).json({ success: false, message: 'Access denied. Vendors cannot create or modify challans.' });
    }
    return requirePagePermission('/challans')(req, res, () => {
        return restrictInspectionUser('managing challans')(req, res, next);
    });
};

/**
 * [SHARED] Challan Management Routes (Delivery, Return & Scrap)
 * Consumed by both Web Application and Mobile App:
 * - Web: client/src/services/challan.service.ts
 * - Mobile: larsentoubro-app/src/features/challans/services/challanService.ts
 */

/**
 * [SHARED] POST /api/challans/delivery - Issue tools via Delivery Challan (DC)
 */
router.post('/delivery', requireChallanWriteAccess, challanController.createDeliveryChallan);

/**
 * [SHARED] POST /api/challans/scrap-delivery - Issue scrap tools via Scrap Delivery Challan (SDC)
 */
router.post('/scrap-delivery', requireChallanWriteAccess, challanController.createScrapDeliveryChallan);

/**
 * [SHARED] POST /api/challans/return - Receive tools back via Return Challan (RC)
 */
router.post('/return', requireChallanWriteAccess, challanController.createReturnChallan);

/**
 * [SHARED] GET /api/challans/next-number - Peek upcoming sequential Challan number for preview
 */
router.get('/next-number', requireChallanReadAccess, challanController.getNextChallanNumber);

/**
 * [SHARED] GET /api/challans - List challans with search and status filtering
 */
router.get('/', requireChallanReadAccess, challanController.getChallans);

/**
 * [SHARED] GET /api/challans/:id - Get challan details and tool items by ID
 */
router.get('/:id', requireChallanReadAccess, challanController.getChallanById);

/**
 * [SHARED] GET /api/challans/:id/pdf - Stream formatted PDF of Delivery/Return Challan
 */
router.get('/:id/pdf', requireChallanReadAccess, challanController.downloadChallanPdf);

/**
 * [SHARED] PUT /api/challans/:id - Update existing challan details
 */
router.put('/:id', requireChallanWriteAccess, challanController.updateDeliveryChallan);

/**
 * [APP] POST /api/challans/:id/cancel - Cancel active Delivery Challan
 * Exclusively used by Mobile App challan action menu.
 */
router.post('/:id/cancel', requireChallanWriteAccess, challanController.cancelDeliveryChallan);

/**
 * [SHARED] POST /api/challans/log-pdf-download - Record PDF download event in challan history
 */
router.post('/log-pdf-download', requireChallanReadAccess, challanController.logPdfDownload);

export default router;
