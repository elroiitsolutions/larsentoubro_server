import mongoose from 'mongoose';
import { env } from './env.js';

export const connectDB = async () => {
    try {
        const conn = await mongoose.connect(env.MONGO_URI, {
            dbName: 'lt',
            serverSelectionTimeoutMS: 5000,
            connectTimeoutMS: 10000
        });
        console.log(`[Database] MongoDB Connected: ${conn.connection.host}, DB: ${conn.connection.db.databaseName}`);
        
        // Ensure any existing 'Returned' challans are updated to 'Completed'
        try {
            await conn.connection.db.collection('challans').updateMany(
                { status: 'Returned' },
                { $set: { status: 'Completed' } }
            );
        } catch (updateErr) {
            console.warn(`[Database] Minor warning during initial challans update:`, updateErr.message);
        }

        // Ensure all users have both '/qr-scanner' and '/scanner' permanently in allowedPages
        try {
            await conn.connection.db.collection('users').updateMany(
                {},
                { $addToSet: { allowedPages: { $each: ['/qr-scanner', '/scanner'] } } }
            );
        } catch (qrErr) {
            console.warn(`[Database] Minor warning during initial user qr-scanner update:`, qrErr.message);
        }

        // Clean up deleted/testing stores and orphaned store references
        try {
            // Delete stores named "testing" (case-insensitive) or flagged as deleted
            await conn.connection.db.collection('stores').deleteMany({
                $or: [
                    { name: { $regex: /^testing$/i } },
                    { isDeleted: true },
                    { status: 'Deleted' }
                ]
            });

            // Clean up any stores whose parent project no longer exists in projects
            const validProjects = await conn.connection.db.collection('projects').find({}, { projection: { _id: 1 } }).toArray();
            const validProjectIds = validProjects.map(p => p._id);
            if (validProjectIds.length > 0) {
                await conn.connection.db.collection('stores').deleteMany({
                    project: { $exists: true, $ne: null, $nin: validProjectIds }
                });
            }

            // Remove non-existent store IDs from all user profiles
            const validStores = await conn.connection.db.collection('stores').find({}, { projection: { _id: 1 } }).toArray();
            const validStoreIds = validStores.map(s => s._id);
            await conn.connection.db.collection('users').updateMany(
                {},
                { $pull: { stores: { $nin: validStoreIds } } }
            );
        } catch (storeCleanErr) {
            console.warn(`[Database] Minor warning during store cleanup:`, storeCleanErr.message);
        }
    } catch (error) {
        console.error(`[Database] Connection error: ${error.message}`);
        console.log(`[Database] Retrying MongoDB connection in 5 seconds...`);
        setTimeout(connectDB, 5000);
    }
};
