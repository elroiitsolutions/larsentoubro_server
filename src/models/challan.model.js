import mongoose from 'mongoose';

const challanItemSchema = new mongoose.Schema({
    tool: { type: mongoose.Schema.Types.ObjectId, ref: 'Tool', required: true },
    toolId: { type: String, required: true },
    description: { type: String, default: '' },
    toolCode: { type: String, default: '' },
    category: { type: String, default: '' },
    capacity: { type: String, default: '' },
    safeWorkingLoad: { type: String, default: '' },
    serialNumber: { type: String, default: '' },
    makeYear: { type: String, default: '' },
    quantity: { type: Number, default: 1 },
    unit: { type: String, default: 'NOS' },
    rate: { type: Number, default: 0 },
    materialCode: { type: String, default: '' },
    remarks: { type: String, default: '' },
    returnStatus: { 
        type: String, 
        enum: ['Sent', 'Returned', 'Missing', 'Pending'], 
        default: 'Sent' 
    },
    returnedAt: { type: Date, default: null },
    returnChallanNumber: { type: String, default: '' },
    returnChallanId: { type: mongoose.Schema.Types.ObjectId, ref: 'Challan', default: null }
}, { _id: false });

const challanSchema = new mongoose.Schema({
    challanNumber: { type: String, unique: true, required: true, index: true },
    challanType: { type: String, enum: ['Delivery', 'Return', 'Transfer', 'Scrap'], required: true },
    status: { type: String, enum: ['Active', 'Completed', 'Cancelled', 'Transfer', 'Returned', 'Pending'], default: 'Active', index: true },
    isScrapDC: { type: Boolean, default: false },
    indentNo: { type: String, default: '' },
    docReferenceCode: { type: String, default: 'ECC-D&M/STR/906' },
    isStoreTransfer: { type: Boolean, default: false },
    project: {
        _id: { type: mongoose.Schema.Types.ObjectId, ref: 'Project' },
        name: { type: String, default: '' },
        projectCode: { type: String, default: '' }
    },
    sourceStore: {
        _id: { type: mongoose.Schema.Types.ObjectId, ref: 'Store' },
        name: { type: String, default: '' },
        storeCode: { type: String, default: '' },
        location: { type: String, default: '' }
    },
    destinationStore: {
        _id: { type: mongoose.Schema.Types.ObjectId, ref: 'Store' },
        name: { type: String, default: '' },
        storeCode: { type: String, default: '' },
        location: { type: String, default: '' }
    },
    siteCode: { type: String, default: '' },
    vendorCode: { type: String, default: '' },
    subcontractorName: { type: String, default: '' },
    locationChainage: { type: String, default: '' },
    workFrontLocation: { type: String, default: '' },
    trnCode: { type: String, default: '' },
    sendingCentreCode: { type: String, default: '' },
    mrNo: { type: String, default: '' },
    mrDate: { type: String, default: '' },
    stockType: { type: String, default: '' },
    ewayBillNo: { type: String, default: '' },
    gatePassNo: { type: String, default: '' },
    gatePassApprovedBy: { type: String, default: '' },
    consignorTaxNo: { type: String, default: '' },
    vehicleNo: { type: String, default: '' },
    lrNo: { type: String, default: '' },
    freightStatus: { type: String, default: '' },
    receiverName: { type: String, default: '' },
    receiverMobile: { type: String, default: '' },
    mrnNo: { type: String, default: '' },
    receiptDate: { type: String, default: '' },
    vendor: {
        _id: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor' },
        name: { type: String, required: false, default: '' },
        vendorCode: { type: String, default: '' },
        address: { type: String, default: '' },
        gstNumber: { type: String, default: '' },
        contactPerson: { type: String, default: '' },
        contactPhone: { type: String, default: '' }
    },
    store: { type: mongoose.Schema.Types.ObjectId, ref: 'Store', required: false },
    challanDate: { type: Date, default: Date.now },
    deliveryDate: { type: Date, default: Date.now },
    remarks: { type: String, default: '' },
    notes: { type: String, default: '' },
    referenceDcId: { type: mongoose.Schema.Types.ObjectId, ref: 'Challan', default: null },
    referenceDcNumber: { type: String, default: '' },
    transferFromDcId: { type: mongoose.Schema.Types.ObjectId, ref: 'Challan', default: null },
    transferFromDcNumber: { type: String, default: '' },
    transferredToDcId: { type: mongoose.Schema.Types.ObjectId, ref: 'Challan', default: null },
    transferredToDcNumber: { type: String, default: '' },
    items: [challanItemSchema],
    toolCount: { type: Number, default: 0 },
    returnedCount: { type: Number, default: 0 },
    missingCount: { type: Number, default: 0 },
    createdBy: {
        _id: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        name: { type: String, default: 'L&T Admin' },
        email: { type: String, default: 'admin@landt.com' },
        role: { type: String, default: '' }
    }
}, {
    timestamps: true
});

// Indexes for fast challan lookup, pagination, sorting and reconciliation
challanSchema.index({ createdAt: -1 });
challanSchema.index({ challanDate: -1 });
challanSchema.index({ status: 1, createdAt: -1 });
challanSchema.index({ challanType: 1, createdAt: -1 });
challanSchema.index({ 'vendor._id': 1, createdAt: -1 });
challanSchema.index({ 'items.tool': 1 });
challanSchema.index({ 'items.tool': 1, challanType: 1, status: 1 });
challanSchema.index({ challanType: 1, status: 1, createdAt: -1 });
challanSchema.index({ 'createdBy._id': 1, createdAt: -1 });

export const Challan = mongoose.model('Challan', challanSchema);
export default Challan;
