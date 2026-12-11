import mongoose from 'mongoose';

const missingToolSchema = new mongoose.Schema({
    tool: { type: mongoose.Schema.Types.ObjectId, ref: 'Tool', required: true, index: true },
    toolIdStr: { type: String, required: true, index: true },
    description: { type: String, default: '' },
    toolCode: { type: String, default: '' },
    project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: false, index: true },
    store: { type: mongoose.Schema.Types.ObjectId, ref: 'Store', required: false, index: true },
    vendor: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: false, index: true },
    vendorName: { type: String, default: '' },
    dcNumber: { type: String, default: '', index: true },
    rcNumber: { type: String, default: '', index: true },
    missingDate: { type: Date, default: Date.now },
    reportedById: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    reportedByEmail: { type: String, default: '' },
    reportedBy: { type: String, default: 'System User' },
    remarks: { type: String, default: '' },
    status: { type: String, default: 'Missing' }
}, {
    timestamps: true
});

export const MissingTool = mongoose.model('MissingTool', missingToolSchema);
export default MissingTool;
