import assert from 'assert';
import ExcelJS from 'exceljs';
import { Readable } from 'stream';
import { createRequire } from 'module';
import { generateDynamicSampleExcelWorkbook } from './src/config/tool-import-template.js';
import {
    safeObjectId,
    stripDangerousKeys,
    escapeRegex,
    sanitizeSpreadsheetCell
} from './src/utils/security.util.js';

// 1. Verify ExcelJS template generation & parsing round-trip
const templateBuf = await generateDynamicSampleExcelWorkbook([]);
assert(Buffer.isBuffer(templateBuf) && templateBuf.length > 1000, 'Expected non-empty xlsx buffer');
assert.strictEqual(templateBuf.subarray(0, 2).toString('utf8'), 'PK', 'Expected ZIP/XLSX magic bytes');

const wb = new ExcelJS.Workbook();
await wb.xlsx.load(templateBuf);
assert(wb.getWorksheet('Tools Import Template'), 'Missing Tools Import Template sheet');
assert(wb.getWorksheet('Field Format Guide'), 'Missing Field Format Guide sheet');

// 2. Verify CSV buffer parsing with ExcelJS
const csvWb = new ExcelJS.Workbook();
await csvWb.csv.read(Readable.from(Buffer.from('description,capacity\nChain Pulley Block,5T\n', 'utf8')));
const csvSheet = csvWb.worksheets[0];
assert.strictEqual(csvSheet.getRow(2).getCell(1).value, 'Chain Pulley Block');

// 3. Verify security utilities
assert.strictEqual(safeObjectId('invalid-id'), null);
assert.strictEqual(safeObjectId({ $ne: null }), null);
const validHex = '507f1f77bcf86cd799439011';
assert.strictEqual(safeObjectId(validHex), validHex);
const stripped = stripDangerousKeys({ name: 'OK', $set: { role: 'Admin' }, '__proto__': {}, 'a.b': 1, parentUser: 'x' }, ['parentUser']);
assert.deepStrictEqual(stripped, { name: 'OK' });
assert.strictEqual(escapeRegex('a+b*(c)?'), 'a\\+b\\*\\(c\\)\\?');
assert.strictEqual(sanitizeSpreadsheetCell('=CMD()'), "'=CMD()");

// 4. Verify offline QR SVG matrix generation via mobile app's qrcode package
const require = createRequire(import.meta.url);
const QRCode = require('../larsentoubro-app/node_modules/qrcode');
const qr = QRCode.create('https://lntqr.com/vt/TEST123', { errorCorrectionLevel: 'M' });
assert(qr.modules.size > 0 && qr.modules.data.length === qr.modules.size * qr.modules.size);

console.log('ALL_VAPT_RUNTIME_CHECKS_PASSED');
