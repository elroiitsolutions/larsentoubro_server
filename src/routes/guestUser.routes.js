import { Router } from 'express';
import guestUserController from '../controllers/guestUser.controller.js';
import { authenticate, requireUsersViewPermission, requireCreateUserPermission } from '../middleware/auth.middleware.js';

const router = Router();

// All routes require authentication
router.use(authenticate);

// Expiry notifications (14th-day warnings) — requires Create & Manage Subusers
router.get('/notifications', requireCreateUserPermission, guestUserController.getExpiringNotifications);

// Guest User CRUD (View allowed for /users page access; mutations require Create & Manage Subusers)
router.post('/', requireCreateUserPermission, guestUserController.createGuestUser);
router.get('/', requireUsersViewPermission, guestUserController.getGuestUsers);
router.get('/:id', requireUsersViewPermission, guestUserController.getGuestUserById);
router.put('/:id', requireCreateUserPermission, guestUserController.updateGuestUser);
router.delete('/:id', requireCreateUserPermission, guestUserController.deleteGuestUser);

// Extension actions
router.post('/:id/extend', requireCreateUserPermission, guestUserController.extendGuestUser);
router.post('/:id/reject', requireCreateUserPermission, guestUserController.rejectGuestUser);

export default router;

