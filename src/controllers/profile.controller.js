import * as profileService from '../services/profile.service.js';
import { Profile } from '../models/profile.model.js';
import { resolveSafeUploadPath } from '../utils/security.util.js';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Base and profile-type specific upload directories
const uploadsDir = path.join(__dirname, '../../uploads/profile-documents');
const vendorUploadsDir = path.join(uploadsDir, 'vendor-documents');
const scrapDealerUploadsDir = path.join(uploadsDir, 'scrap-dealer-documents');
const supplierUploadsDir = path.join(uploadsDir, 'supplier-documents');

// Ensure all upload directories exist
[uploadsDir, vendorUploadsDir, scrapDealerUploadsDir, supplierUploadsDir].forEach(dir => {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
});

/**
 * Resolves the destination directory based on the profile type
 */
export const getProfileUploadDir = (profileType) => {
    const normalized = (profileType || '').toLowerCase();
    if (normalized.includes('vendor') || normalized === 'subcontractor') {
        return vendorUploadsDir;
    }
    if (normalized.includes('scrap') || normalized === 'scrapdealer') {
        return scrapDealerUploadsDir;
    }
    if (normalized.includes('supplier')) {
        return supplierUploadsDir;
    }
    return uploadsDir;
};

/**
 * Pre-upload middleware to resolve profileType by looking up the profile before Multer writes to disk
 */
export const resolveProfileUploadDir = async (req, res, next) => {
    try {
        const { id } = req.params;
        if (id && !req.profileType) {
            const profile = await profileService.getProfileById(id);
            if (profile) {
                req.profileType = profile.profileType;
            }
        }
        next();
    } catch (err) {
        next(err);
    }
};

// Multer Storage Configuration
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        const type = req.profileType || req.query?.profileType || req.query?.type || req.body?.profileType;
        const targetDir = getProfileUploadDir(type);
        if (!fs.existsSync(targetDir)) {
            fs.mkdirSync(targetDir, { recursive: true });
        }
        cb(null, targetDir);
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname);
        const nameWithoutExt = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9]/g, '_');
        cb(null, `${nameWithoutExt}_${uniqueSuffix}${ext}`);
    }
});

/**
 * [WEB] Profile Document Upload Multer Configuration
 * Exclusively consumed by Web Application document attachment forms.
 */
export const upload = multer({
    storage,
    limits: { fileSize: 25 * 1024 * 1024 }, // 25MB max file size limit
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
 * [SHARED] Profile Directory Controller
 * Core directory endpoints used by both Web and Mobile; document endpoints used by Web.
 */

/**
 * [SHARED] getProfiles - List subcontractor, vendor, and team profiles
 */
export const getProfiles = async (req, res, next) => {
    try {
        const result = await profileService.getProfiles(req.query, req.user);
        res.status(200).json({ success: true, ...result });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] getProfileById - Fetch profile details and metrics
 */
export const getProfileById = async (req, res, next) => {
    try {
        const profile = await profileService.getProfileById(req.params.id, req.user);
        res.status(200).json({ success: true, data: profile });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] createProfile - Create a new profile entry
 */
export const createProfile = async (req, res, next) => {
    try {
        const profile = await profileService.createProfile(req.body, req.user);
        res.status(201).json({ success: true, data: profile });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] updateProfile - Update existing profile entry
 */
export const updateProfile = async (req, res, next) => {
    try {
        const profile = await profileService.updateProfile(req.params.id, req.body, req.user);
        res.status(200).json({ success: true, data: profile });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] deleteProfile - Delete profile entry
 */
export const deleteProfile = async (req, res, next) => {
    try {
        const profile = await profileService.deleteProfile(req.params.id, req.user);
        res.status(200).json({ success: true, message: 'Profile deleted successfully', data: profile });
    } catch (error) {
        next(error);
    }
};

const isProfileCreatorOrAdmin = (profile, user) => {
    if (!user) return false;
    if (user.role === 'Admin') return true;
    const c = profile?.createdBy;
    if (!c) return false;
    if (c._id && user._id && String(c._id) === String(user._id)) return true;
    if (c.email && user.email && c.email.toLowerCase() === user.email.toLowerCase()) return true;
    if (c.name && user.name && c.name.toLowerCase() === user.name.toLowerCase()) return true;
    if (c.name && user.username && c.name.toLowerCase() === user.username.toLowerCase()) return true;
    return false;
};

/**
 * Pre-upload authorization check so unauthorized users cannot write files to disk.
 */
export const authorizeProfileDocumentAccess = async (req, res, next) => {
    try {
        const profile = await profileService.getProfileById(req.params.id, req.user);
        if (!isProfileCreatorOrAdmin(profile, req.user)) {
            return res.status(403).json({ success: false, message: 'Access denied. You cannot manage documents for this profile.' });
        }
        req.profileType = profile.profileType;
        next();
    } catch (error) {
        next(error);
    }
};

/**
 * [WEB] uploadDocument - Attach file document to profile
 * Exclusively used by Web profile manager UI.
 */
export const uploadDocument = async (req, res, next) => {
    try {
        const { id } = req.params;
        const profile = await profileService.getProfileById(id, req.user);
        if (!isProfileCreatorOrAdmin(profile, req.user)) {
            return res.status(403).json({ success: false, message: 'Access denied. You cannot upload documents for this profile.' });
        }

        const { title, documentType } = req.body;
        const file = req.file;

        if (!file) {
            return res.status(400).json({ success: false, message: 'No file uploaded' });
        }

        const fileUrl = `/api/profiles/documents/file/${file.filename}`;

        const docData = {
            title: title || file.originalname,
            documentType: documentType || 'Other',
            fileName: file.filename,
            originalName: file.originalname,
            fileUrl,
            filePath: file.path,
            fileType: file.mimetype,
            fileSize: file.size,
            uploadedAt: new Date(),
            uploadedBy: req.user ? (req.user.name || req.user.email) : 'System Admin'
        };

        const updatedProfile = await profileService.addDocument(id, docData);
        res.status(200).json({ success: true, message: 'Document uploaded successfully', data: updatedProfile });
    } catch (error) {
        next(error);
    }
};

/**
 * [WEB] deleteDocument - Remove attached file document from profile
 * Exclusively used by Web profile manager UI.
 */
export const deleteDocument = async (req, res, next) => {
    try {
        const { id, docId } = req.params;
        const profile = await profileService.getProfileById(id, req.user);
        if (!isProfileCreatorOrAdmin(profile, req.user)) {
            return res.status(403).json({ success: false, message: 'Access denied. You cannot delete documents from this profile.' });
        }

        const targetDoc = (profile.documents || []).find(d => d._id.toString() === docId.toString());
        if (targetDoc && targetDoc.fileName) {
            const safeName = path.basename(String(targetDoc.fileName).trim());
            const candidateDirs = [
                vendorUploadsDir,
                scrapDealerUploadsDir,
                supplierUploadsDir,
                uploadsDir
            ];
            for (const baseDir of candidateDirs) {
                const { resolvedPath } = resolveSafeUploadPath([baseDir], safeName);
                if (resolvedPath && fs.existsSync(resolvedPath)) {
                    try {
                        fs.unlinkSync(resolvedPath);
                        break;
                    } catch (fsErr) {
                        console.error("Error removing file from disk:", fsErr);
                    }
                }
            }
        }

        const updatedProfile = await profileService.deleteDocument(id, docId);
        res.status(200).json({ success: true, message: 'Document deleted successfully', data: updatedProfile });
    } catch (error) {
        next(error);
    }
};

/**
 * [WEB] downloadDocumentFile - Serve uploaded document binary from disk
 * Searches across type-specific folders (vendor-documents, scrap-dealer-documents, supplier-documents)
 * and falls back to root profile-documents for full backward compatibility.
 */
export const downloadDocumentFile = async (req, res, next) => {
    try {
        const safeFilename = path.basename(String(req.params.filename || '').trim());
        if (!safeFilename || safeFilename === '.' || safeFilename === '..') {
            return res.status(400).json({ success: false, message: 'Invalid filename' });
        }

        if (req.user && req.user.role !== 'Admin') {
            const ownerProfile = await Profile.findOne({ 'documents.fileName': safeFilename })
                .select('createdBy')
                .lean();
            if (!ownerProfile) {
                return res.status(404).json({ success: false, message: 'File not found' });
            }
            if (!isProfileCreatorOrAdmin(ownerProfile, req.user)) {
                return res.status(403).json({ success: false, message: 'Access denied.' });
            }
        }

        const candidateDirs = [
            vendorUploadsDir,
            scrapDealerUploadsDir,
            supplierUploadsDir,
            uploadsDir
        ];

        for (const baseDir of candidateDirs) {
            const resolvedBase = path.resolve(baseDir);
            const resolvedFile = path.resolve(resolvedBase, safeFilename);
            if (!resolvedFile.startsWith(resolvedBase + path.sep)) {
                return res.status(400).json({ success: false, message: 'Invalid file path' });
            }
            if (fs.existsSync(resolvedFile)) {
                res.setHeader('X-Content-Type-Options', 'nosniff');
                res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
                const ext = path.extname(safeFilename).toLowerCase();
                const isSafeInline = ['.pdf', '.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext);
                res.setHeader('Content-Disposition', `${isSafeInline ? 'inline' : 'attachment'}; filename="${safeFilename.replace(/"/g, '')}"`);
                return res.sendFile(resolvedFile);
            }
        }

        return res.status(404).json({ success: false, message: 'File not found on server' });
    } catch (error) {
        next(error);
    }
};
