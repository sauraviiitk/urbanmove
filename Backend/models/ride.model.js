const mongoose = require('mongoose');

const rideSchema = new mongoose.Schema({
    passengerId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true
    },
    captainId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Captain',
        default: null
    },
    pickup: {
        lat: { type: Number, required: true },
        lng: { type: Number, required: true },
        address: { type: String, required: true } 
    },
    destination: {
        lat: { type: Number, required: true },
        lng: { type: Number, required: true },
        address: { type: String, required: true } 
    },
    fare: {
        type: Number,
        required: true
    },
    otp: {
        type: String,
        select: false,
        required: true
    },
    status: {
        type: String,
        enum: ['PENDING', 'ACCEPTED', 'ARRIVED', 'ONGOING', 'COMPLETED', 'CANCELLED'],
        default: 'PENDING'
    },
    clientRequestId: {
        type: String,
        index: true,
        sparse: true,
        unique: true 
    },
    distanceKm: {
        type: Number,
        required: true
    },
    durationMin: {
        type: Number,
        required: true
    },
    // Captains this request was offered to, so cancel/accept/expiry events go only to
    // them instead of to every connected socket. Internal: not returned by default.
    offeredCaptainIds: {
        type: [mongoose.Schema.Types.ObjectId],
        select: false,
        default: undefined
    },
    // Why a CANCELLED ride was cancelled.
    cancelReason: {
        type: String,
        enum: ['PASSENGER', 'NO_CAPTAIN_FOUND']
    },
    // true while the ride is in progress (any non-terminal status). Kept in sync with
    // `status` by the hooks below; backs the one-active-ride-per-passenger index.
    isActive: {
        type: Boolean,
        default: true
    }
}, { timestamps: true });

const ACTIVE_STATUSES = ['PENDING', 'ACCEPTED', 'ARRIVED', 'ONGOING'];
const TERMINAL_STATUSES = ['COMPLETED', 'CANCELLED'];

// A passenger can hold at most one active ride. Enforced by MongoDB itself, so two
// concurrent /request calls can't both insert: the second fails with E11000.
// (Equality on a boolean is used because partial indexes can't use $in on older MongoDB.)
rideSchema.index(
    { passengerId: 1 },
    {
        unique: true,
        partialFilterExpression: { isActive: true },
        name: 'one_active_ride_per_passenger'
    }
);

// A captain can be assigned to at most one active ride. Two concurrent /accept calls
// by the same captain on different rides: the second update fails with E11000.
// $type "objectId" skips PENDING rides, whose captainId is still null.
rideSchema.index(
    { captainId: 1 },
    {
        unique: true,
        partialFilterExpression: { isActive: true, captainId: { $type: 'objectId' } },
        name: 'one_active_ride_per_captain'
    }
);

// Supports the stale-PENDING sweep: { status: 'PENDING', createdAt: { $lt: cutoff } }.
rideSchema.index({ status: 1, createdAt: 1 });

// Active-ride lookups and history pages ({ passengerId|captainId, status }, sorted by
// createdAt). The unique indexes above are partial, so they can't serve these queries.
rideSchema.index({ passengerId: 1, createdAt: -1 });
rideSchema.index({ captainId: 1, createdAt: -1 });

// Keep isActive in sync whenever status is written, so no caller has to remember it.
rideSchema.pre('save', function () {
    if (this.isModified('status')) {
        this.isActive = !TERMINAL_STATUSES.includes(this.status);
    }
});

rideSchema.pre(['findOneAndUpdate', 'updateOne', 'updateMany'], function () {
    const update = this.getUpdate() || {};
    const status = update.$set?.status ?? update.status;
    if (status !== undefined) {
        this.set({ isActive: !TERMINAL_STATUSES.includes(status) });
    }
});

const Ride = mongoose.model('Ride', rideSchema);
Ride.ACTIVE_STATUSES = ACTIVE_STATUSES;
Ride.TERMINAL_STATUSES = TERMINAL_STATUSES;

module.exports = Ride;