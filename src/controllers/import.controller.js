import ExcelJS from 'exceljs';
import { Readable } from 'stream';
import { Tool } from '../models/tool.model.js';
import { Store } from '../models/store.model.js';
import { ImportJob } from '../models/importJob.model.js';
import ToolIdGenerator from '../utils/tool-id.js';
import {
    buildDynamicImportColumns,
    isInstructionRow,
    getColumnValue,
    generateDynamicSampleExcelWorkbook
} from '../config/tool-import-template.js';
import { FormDefinition } from '../models/formDefinition.model.js';
import { processImportJob, addJobListener, removeJobListener } from '../services/importWorker.service.js';
import { escapeRegex, extractIdStrings } from '../utils/security.util.js';
import mongoose from 'mongoose';

const canUserAccessImportStore = (user, storeId) => {
    if (!user) return false;
    if (user.role === 'Vendor') return false;
    if (user.role !== 'Admin' && user.hasInspectionAccess) return false;
    if (user.role === 'Admin') return true;
    const assignedStoreIds = extractIdStrings(user.stores || []);
    return Boolean(storeId && assignedStoreIds.includes(String(storeId)));
};

const canUserAccessImportJob = (user, job, routeStoreId = null) => {
    if (!user || !job) return false;
    if (routeStoreId && job.store && String(job.store) !== String(routeStoreId)) return false;
    if (user.role === 'Admin') return true;
    if (user.role === 'Vendor' || user.hasInspectionAccess) return false;
    if (job.store && canUserAccessImportStore(user, job.store)) return true;
    return Boolean(job.createdBy && String(job.createdBy) === String(user._id));
};

/**
 * [SHARED] & [WEB] Import Controller
 * Bulk tool import engine supporting Excel validation, background processing, and SSE streaming.
 * Core sample download, preview, and commit are [SHARED] (Web & Mobile BulkImportModal).
 * SSE progress streaming and paginated job views are [WEB] exclusive.
 */

/**
 * [SHARED] downloadStoreToolsSample - Generate and download dynamic Excel template for bulk tool import
 */
const MAX_IMPORT_ROWS = 25000;
const DANGEROUS_HEADER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const extractExcelCellValue = (val) => {
    if (val === undefined || val === null) return '';
    if (val instanceof Date) return val;
    if (typeof val === 'object') {
        if ('result' in val && val.result !== undefined) {
            return extractExcelCellValue(val.result);
        }
        if (Array.isArray(val.richText)) {
            return val.richText.map(part => part?.text || '').join('');
        }
        if ('text' in val && val.text !== undefined) {
            return String(val.text);
        }
        if ('hyperlink' in val && val.hyperlink !== undefined) {
            return String(val.text || val.hyperlink);
        }
        return '';
    }
    return val;
};

const parseSpreadsheetBufferRows = async (buffer, originalname = '') => {
    const ext = String(originalname || '').toLowerCase();
    // Detect legacy binary OLE2 .xls header (D0 CF 11 E0)
    const isOle2Binary = buffer && buffer.length >= 4 &&
        buffer[0] === 0xD0 && buffer[1] === 0xCF && buffer[2] === 0x11 && buffer[3] === 0xE0;
    if (ext.endsWith('.xls') || isOle2Binary) {
        const err = new Error('Legacy binary .xls files are not supported. Please save the spreadsheet as .xlsx or .csv and re-upload.');
        err.statusCode = 400;
        throw err;
    }

    const workbook = new ExcelJS.Workbook();
    if (ext.endsWith('.csv')) {
        await workbook.csv.read(Readable.from(buffer));
    } else {
        await workbook.xlsx.load(buffer);
    }

    const sheet = workbook.worksheets[0];
    if (!sheet) {
        return [];
    }

    if (sheet.rowCount - 1 > MAX_IMPORT_ROWS) {
        const err = new Error(`Import exceeds maximum allowed limit of ${MAX_IMPORT_ROWS} rows per file.`);
        err.statusCode = 400;
        throw err;
    }

    const headerRow = sheet.getRow(1);
    const headersByCol = new Map();
    headerRow.eachCell({ includeEmpty: false }, (cell, colNumber) => {
        const headerText = String(extractExcelCellValue(cell.value) || '').trim();
        if (headerText && !DANGEROUS_HEADER_KEYS.has(headerText)) {
            headersByCol.set(colNumber, headerText);
        }
    });

    if (headersByCol.size === 0) {
        return [];
    }

    const rows = [];
    for (let rowIndex = 2; rowIndex <= sheet.rowCount; rowIndex++) {
        const excelRow = sheet.getRow(rowIndex);
        if (!excelRow || !excelRow.hasValues) continue;
        const rowObj = {};
        let hasAnyValue = false;
        headersByCol.forEach((headerName, colNumber) => {
            const rawVal = extractExcelCellValue(excelRow.getCell(colNumber).value);
            if (rawVal !== '' && rawVal !== null && rawVal !== undefined) {
                hasAnyValue = true;
                rowObj[headerName] = rawVal;
            }
        });
        if (hasAnyValue) {
            rows.push(rowObj);
        }
    }
    return rows;
};

const downloadStoreToolsSample = async (req, res, next) => {
    try {
        const form = await FormDefinition.findOne({ slug: 'tool-form', isActive: true });
        const formFields = form ? form.fields : [];
        const buffer = await generateDynamicSampleExcelWorkbook(formFields);
        res.setHeader('Content-Disposition', 'attachment; filename="tools_import_sample.xlsx"');
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.send(buffer);
    } catch (error) {
        next(error);
    }
};

const formatImportDateValue = (val) => {
    if (val === undefined || val === null) return '';
    if (val instanceof Date) {
        if (isNaN(val.getTime())) return '';
        const mm = String(val.getMonth() + 1).padStart(2, '0');
        const dd = String(val.getDate()).padStart(2, '0');
        const yyyy = val.getFullYear();
        return `${dd}/${mm}/${yyyy}`;
    }
    const str = String(val).trim();
    if (!str) return '';

    // Handle raw Excel serial date number like 46165
    if (!isNaN(Number(str)) && Number(str) > 30000 && Number(str) < 100000 && !str.includes('/') && !str.includes('-')) {
        const excelEpoch = new Date(Date.UTC(1899, 11, 30));
        const dateObj = new Date(excelEpoch.getTime() + Number(str) * 86400000);
        if (!isNaN(dateObj.getTime())) {
            const mm = String(dateObj.getUTCMonth() + 1).padStart(2, '0');
            const dd = String(dateObj.getUTCDate()).padStart(2, '0');
            const yyyy = dateObj.getUTCFullYear();
            return `${dd}/${mm}/${yyyy}`;
        }
    }

    // Handle invalid parsed string formats like 1/1/46165
    if (str.includes('/')) {
        const parts = str.split('/');
        if (parts.length === 3) {
            const yearNum = Number(parts[2]);
            if (!isNaN(yearNum) && yearNum > 30000 && yearNum < 100000) {
                const excelEpoch = new Date(Date.UTC(1899, 11, 30));
                const dateObj = new Date(excelEpoch.getTime() + yearNum * 86400000);
                if (!isNaN(dateObj.getTime())) {
                    const mm = String(dateObj.getUTCMonth() + 1).padStart(2, '0');
                    const dd = String(dateObj.getUTCDate()).padStart(2, '0');
                    const yyyy = dateObj.getUTCFullYear();
                    return `${dd}/${mm}/${yyyy}`;
                }
            }
        }
    }

    return str;
};

/**
 * [SHARED] previewStoreToolsImport - Parse spreadsheet, validate records, create ImportJob, and return summary
 * Consumed by both Web and Mobile BulkImportModal.
 */
const previewStoreToolsImport = async (req, res, next) => {
    try {
        const { storeId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(storeId)) {
            return res.status(400).json({ success: false, message: 'Invalid store ID.' });
        }
        if (!canUserAccessImportStore(req.user, storeId)) {
            return res.status(403).json({ success: false, message: 'Access denied. You cannot import tools into this store.' });
        }

        const targetStore = await Store.findById(storeId).populate('project');
        if (!targetStore) {
            return res.status(404).json({ success: false, message: 'Target store not found.' });
        }

        if (!req.file) {
            return res.status(400).json({ success: false, message: 'No file uploaded' });
        }

        const rows = await parseSpreadsheetBufferRows(req.file.buffer, req.file.originalname);

        const form = await FormDefinition.findOne({ slug: 'tool-form', isActive: true });
        const formFields = form ? form.fields : [];
        const dynamicColumns = buildDynamicImportColumns(formFields);

        // Define base schema keys from Tool model
        const coreKeys = [
            'description', 'toolCode', 'makeYear', 'capacity', 'safeWorkingLoad',
            'toolType', 'metalType', 'toolVariant', 'purchaserName', 'purchaserContact',
            'supplierCode', 'dateOfSupply', 'validityPeriod', 'testCertificate',
            'project', 'currentSite', 'projectName', 'storeName',
            'subcontractorName', 'subcontractorCode', 'subcontractorMobile',
            'jobCode', 'jobDescription', 'remarks'
        ];

        const parsedRecords = [];
        const projectObj = targetStore.project;
        const projectNameStr = projectObj ? (projectObj.name || projectObj.projectName || String(projectObj._id || '')) : '';
        const storeNameStr = targetStore.name || '';

        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const rowNumber = i + 2;

            if (isInstructionRow(row)) {
                continue;
            }

            const errors = [];
            const toolData = {
                isValid: true,
                errors,
                rowNumber,
                customFields: {}
            };

            toolData.project = projectObj ? projectObj._id : targetStore._id;
            toolData.currentSite = targetStore._id;
            toolData.projectName = projectNameStr;
            toolData.storeName = storeNameStr;

            for (const colDef of dynamicColumns) {
                let val = getColumnValue(row, colDef);

                const colNameNorm = (colDef.name || '').toLowerCase();
                const colHeaderNorm = (colDef.header || '').toLowerCase();
                const isProjectCol = colNameNorm.includes('project') || colHeaderNorm.includes('project');
                const isStoreCol = colNameNorm.includes('store') || colHeaderNorm.includes('store') || colHeaderNorm.includes('site');

                if ((val === undefined || val === null || String(val).trim() === '')) {
                    if (isProjectCol && projectNameStr) {
                        val = projectNameStr;
                    } else if (isStoreCol && storeNameStr) {
                        val = storeNameStr;
                    }
                }

                if (colDef.required && (val === undefined || val === null || String(val).trim() === '')) {
                    errors.push(`${colDef.header} is required`);
                }

                if (val !== undefined && val !== null) {
                    let stringVal = String(val).trim();
                    const isDateField = colDef.type === 'date' || colDef.name === 'dateOfSupply' || colDef.name.toLowerCase().includes('date');
                    if (isDateField) {
                        stringVal = formatImportDateValue(val);
                    }

                    if (coreKeys.includes(colDef.name)) {
                        toolData[colDef.name] = stringVal;
                    } else {
                        toolData.customFields[colDef.name] = stringVal;
                    }
                }
            }

            // Automatic Validation Period Generation based on Purchaser Name
            const purchaserStr = (toolData.purchaserName || '').trim().toLowerCase();
            const rawValidity = (toolData.validityPeriod || '').trim();

            if (!rawValidity || rawValidity === '' || rawValidity === 'N/A' || rawValidity === '-') {
                if (purchaserStr === 'third party inspection' || purchaserStr.includes('third party inspection')) {
                    toolData.validityPeriod = '1 Year';
                } else {
                    toolData.validityPeriod = '3 Years';
                }
            }

            toolData.isValid = errors.length === 0;
            parsedRecords.push(toolData);
        }

        const validCount = parsedRecords.filter(r => r.isValid).length;
        const invalidCount = parsedRecords.filter(r => !r.isValid).length;

        // Store in ImportJob instead of sending everything to the client
        const importJob = new ImportJob({
            store: targetStore._id,
            project: projectObj ? projectObj._id : undefined,
            status: 'preview_ready',
            totalRows: parsedRecords.length,
            validCount,
            invalidCount,
            columns: dynamicColumns,
            records: parsedRecords,
            originalFileName: req.file.originalname,
            createdBy: req.user?._id
        });

        await importJob.save();

        // Return summary + first page of records (not all 100K)
        const pageSize = 25;
        const firstPageRecords = parsedRecords.slice(0, pageSize);

        res.status(200).json({
            success: true,
            data: {
                jobId: importJob._id,
                totalRows: parsedRecords.length,
                validCount,
                invalidCount,
                columns: dynamicColumns,
                records: firstPageRecords,
                pagination: {
                    page: 1,
                    pageSize,
                    totalPages: Math.ceil(parsedRecords.length / pageSize)
                }
            }
        });

    } catch (error) {
        next(error);
    }
};

/**
 * [WEB] getImportJobRecords - Paginated preview records from a stored ImportJob
 * Exclusively consumed by Web Application bulk import wizard.
 */
const getImportJobRecords = async (req, res, next) => {
    try {
        const { storeId, jobId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(jobId)) {
            return res.status(400).json({ success: false, message: 'Invalid import job ID' });
        }
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const pageSize = Math.min(200, Math.max(1, parseInt(req.query.pageSize, 10) || 25));

        const job = await ImportJob.findById(jobId).lean();
        if (!job) {
            return res.status(404).json({ success: false, message: 'Import job not found' });
        }
        if (!canUserAccessImportJob(req.user, job, storeId)) {
            return res.status(403).json({ success: false, message: 'Access denied to this import job' });
        }

        const startIndex = (page - 1) * pageSize;
        const endIndex = Math.min(startIndex + pageSize, job.records.length);
        const records = job.records.slice(startIndex, endIndex);

        res.status(200).json({
            success: true,
            data: {
                records,
                pagination: {
                    page,
                    pageSize,
                    totalPages: Math.ceil(job.records.length / pageSize),
                    totalRecords: job.records.length
                }
            }
        });
    } catch (error) {
        next(error);
    }
};

/**
 * [WEB] getImportJobStatus - Query import job execution state and summary
 * Exclusively consumed by Web Application bulk import wizard.
 */
const getImportJobStatus = async (req, res, next) => {
    try {
        const { storeId, jobId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(jobId)) {
            return res.status(400).json({ success: false, message: 'Invalid import job ID' });
        }
        const job = await ImportJob.findById(jobId).select('-records').lean();

        if (!job) {
            return res.status(404).json({ success: false, message: 'Import job not found' });
        }
        if (!canUserAccessImportJob(req.user, job, storeId)) {
            return res.status(403).json({ success: false, message: 'Access denied to this import job' });
        }

        res.status(200).json({
            success: true,
            data: job
        });
    } catch (error) {
        next(error);
    }
};

/**
 * [SHARED] commitStoreToolsImport - Kick off background batch import processing
 * Consumed by both Web and Mobile BulkImportModal.
 */
const commitStoreToolsImport = async (req, res, next) => {
    try {
        const { storeId } = req.params;
        const { jobId } = req.body;
        if (!mongoose.Types.ObjectId.isValid(storeId) || !mongoose.Types.ObjectId.isValid(jobId)) {
            return res.status(400).json({ success: false, message: 'Invalid store ID or job ID.' });
        }
        if (!canUserAccessImportStore(req.user, storeId)) {
            return res.status(403).json({ success: false, message: 'Access denied. You cannot commit imports for this store.' });
        }

        const targetStore = await Store.findById(storeId).populate('project');
        if (!targetStore) {
            return res.status(404).json({ success: false, message: 'Target store not found.' });
        }

        const existingJob = await ImportJob.findById(jobId);
        if (!existingJob) {
            return res.status(404).json({ success: false, message: 'Import job not found.' });
        }
        if (!canUserAccessImportJob(req.user, existingJob, storeId)) {
            return res.status(403).json({ success: false, message: 'Access denied to this import job.' });
        }

        // Atomically transition from preview_ready -> processing to prevent double-commit races
        const job = await ImportJob.findOneAndUpdate(
            { _id: jobId, store: storeId, status: 'preview_ready' },
            { $set: { status: 'processing' } },
            { new: true }
        );
        if (!job) {
            return res.status(409).json({
                success: false,
                message: `Import job cannot be started because its current status is '${existingJob.status}'.`
            });
        }

        // Respond immediately — the client will track progress via SSE
        res.status(202).json({
            success: true,
            message: 'Import job started. Track progress via SSE.',
            data: {
                jobId: job._id,
                status: 'processing',
                totalToProcess: job.validCount
            }
        });

        // Fire-and-forget: process in background
        processImportJob(jobId, targetStore).catch(err => {
            console.error(`[ImportController] Background processing error for job ${jobId}:`, err);
        });

    } catch (error) {
        next(error);
    }
};

/**
 * [WEB] streamImportJobProgress - SSE endpoint to stream real-time progress updates for import job
 * Exclusively consumed by Web Application bulk import wizard.
 */
const streamImportJobProgress = async (req, res, next) => {
    try {
        const { storeId, jobId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(jobId)) {
            return res.status(400).json({ success: false, message: 'Invalid import job ID' });
        }

        const job = await ImportJob.findById(jobId).select('-records').lean();
        if (!job) {
            return res.status(404).json({ success: false, message: 'Import job not found' });
        }
        if (!canUserAccessImportJob(req.user, job, storeId)) {
            return res.status(403).json({ success: false, message: 'Access denied to this import job' });
        }

        // Set up SSE headers
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();

        // If job is already completed/failed, send final state and close
        if (job.status === 'completed' || job.status === 'failed') {
            res.write(`data: ${JSON.stringify({ status: job.status, progress: job.progress })}\n\n`);
            res.end();
            return;
        }

        // Send initial state
        res.write(`data: ${JSON.stringify({ status: job.status, progress: job.progress })}\n\n`);

        // Register this response stream for progress updates
        addJobListener(jobId, res);

        // Cleanup on client disconnect
        req.on('close', () => {
            removeJobListener(jobId, res);
        });

    } catch (error) {
        next(error);
    }
};

/**
 * [WEB] getImportedJobTools - Retrieve created tools for an import job with pagination
 * Exclusively consumed by Web Application bulk import wizard.
 */
const getImportedJobTools = async (req, res, next) => {
    try {
        const { storeId, jobId } = req.params;
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const pageSize = Math.min(200, Math.max(1, parseInt(req.query.pageSize, 10) || 24));
        const search = req.query.search ? String(req.query.search).trim() : '';
        const filter = req.query.filter || 'all'; // 'all' | 'printed' | 'unprinted'
        const offset = req.query.offset !== undefined ? parseInt(req.query.offset, 10) : undefined;
        const limit = req.query.limit !== undefined ? Math.min(200, parseInt(req.query.limit, 10)) : undefined;

        if (!mongoose.Types.ObjectId.isValid(jobId)) {
            return res.status(400).json({ success: false, message: 'Invalid import job ID' });
        }
        const job = await ImportJob.findById(jobId).lean();
        if (!job) {
            return res.status(404).json({ success: false, message: 'Import job not found' });
        }
        if (!canUserAccessImportJob(req.user, job, storeId)) {
            return res.status(403).json({ success: false, message: 'Access denied to this import job' });
        }

        const toolIds = job.createdToolIds || job.progress?.createdToolIds || [];
        
        let query = {};
        if (toolIds.length > 0) {
            query.toolId = { $in: toolIds };
        } else {
            // Fallback for ongoing or legacy jobs
            query.currentSite = storeId;
            query.createdAt = { $gte: job.createdAt };
        }
        query.isDeleted = { $ne: true };

        // Overall stats (printed vs unprinted) within this import job
        const [totalCount, printedCount] = await Promise.all([
            Tool.countDocuments(query),
            Tool.countDocuments({ ...query, isPrinted: true })
        ]);
        const unprintedCount = Math.max(0, totalCount - printedCount);

        // Apply filters
        if (filter === 'printed') {
            query.isPrinted = true;
        } else if (filter === 'unprinted') {
            query.isPrinted = { $ne: true };
        }

        if (search) {
            const safeSearch = escapeRegex(search);
            query.$or = [
                { toolId: { $regex: safeSearch, $options: 'i' } },
                { description: { $regex: safeSearch, $options: 'i' } },
                { toolCode: { $regex: safeSearch, $options: 'i' } }
            ];
        }

        const filteredTotal = await Tool.countDocuments(query);

        // Determine skip & limit (supports page/pageSize OR direct offset/limit)
        const effectiveLimit = limit !== undefined ? limit : pageSize;
        const effectiveSkip = offset !== undefined ? offset : (page - 1) * effectiveLimit;
        const totalPages = Math.ceil(filteredTotal / effectiveLimit) || 1;

        const tools = await Tool.find(query)
            .sort({ serialNumber: 1, createdAt: 1 })
            .skip(effectiveSkip)
            .limit(effectiveLimit)
            .select('toolId serialNumber description toolCode dateOfSupply validityPeriod qrLink isPrinted currentSite project subcontractorName safeWorkingLoad capacity metalType toolVariant makeYear')
            .lean();

        // Ensure every tool has a qrLink populated
        const toolsWithLink = tools.map(t => ({
            ...t,
            qrLink: t.qrLink || ToolIdGenerator.generateQrLink(t.toolId)
        }));

        return res.status(200).json({
            success: true,
            data: {
                tools: toolsWithLink,
                pagination: {
                    page: offset !== undefined ? Math.floor(offset / effectiveLimit) + 1 : page,
                    pageSize: effectiveLimit,
                    total: filteredTotal,
                    totalPages
                },
                stats: {
                    total: totalCount,
                    printedCount,
                    unprintedCount
                },
                jobStatus: job.status,
                progress: job.progress
            }
        });
    } catch (error) {
        next(error);
    }
};

export const importController = {
    previewStoreToolsImport,
    commitStoreToolsImport,
    downloadStoreToolsSample,
    getImportJobRecords,
    getImportJobStatus,
    streamImportJobProgress,
    getImportedJobTools
};
