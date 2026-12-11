import express from 'express';
import { getDashboardStats, extendToolLife } from '../controllers/dashboard.controller.js';
import { authenticate, requirePagePermission, requireInspectionPermission } from '../middleware/auth.middleware.js';

const router = express.Router();

router.use(authenticate, requirePagePermission('/dashboard'));

/**
 * [SHARED] Dashboard & Analytics Endpoints
 * Consumed by both Web Application and Mobile App:
 * - Web: client/src/services/dashboard.service.ts
 * - Mobile: larsentoubro-app/src/features/dashboard/services/dashboardService.ts
 */

/**
 * [SHARED] GET /api/dashboard/stats
 * Retrieves overview KPIs, tool status breakdowns, recent activity, and expiry warnings.
 */
router.get('/stats', getDashboardStats);

/**
 * [SHARED] POST /api/dashboard/tools/:toolId/extend-life
 * Extends expiration / validity life of a tool directly from dashboard alerts.
 */
router.post('/tools/:toolId/extend-life', requireInspectionPermission, extendToolLife);

export default router;
