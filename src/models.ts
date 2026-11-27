import mongoose, { Schema, type InferSchemaType } from 'mongoose';

const userId = { type: String, required: true, minlength: 1, maxlength: 128 } as const;
const definitionSchema = new Schema({
  description: { type: String, required: true, trim: true, maxlength: 1000 },
  title: { type: String, required: true, trim: true, maxlength: 160 },
  message: { type: String, required: true, trim: true, maxlength: 5000 },
  expiration_time: { type: Number, required: true, min: 1, max: 2592000, validate: Number.isInteger },
  type: { type: String, required: true, enum: ['Group', 'Individual', 'General'] },
  // Undefined preserves the original online-only General audience for existing definitions.
  // When supplied at creation, this immutable list includes offline recipients as well.
  users_list: {
    type: [String], default: undefined,
    validate: {
      validator: (values: string[] | undefined) => values === undefined || (Array.isArray(values)
        && values.length >= 1 && values.length <= 10000 && new Set(values).size === values.length
        && values.every(id => typeof id === 'string' && id.length > 0 && id.length <= 128
          && id.trim() === id && !/[\x00-\x1f]/.test(id))),
      message: 'users_list must contain 1–10000 unique valid user IDs',
    },
  },
  created_user_id: userId,
  dispatch_state: { type: String, enum: ['Draft', 'Dispatching', 'Dispatched', 'Expired'], default: 'Draft', required: true },
  target_key: String,
  reuse_source_id: { type: Schema.Types.ObjectId, ref: 'NotificationType' },
  recipient_ids: { type: [String], default: [] }, // durable, bounded recipient snapshot
  dispatched_at: Date,
  expires_at: Date,
}, { timestamps: true, collection: 'Notification_type', strict: 'throw' });
definitionSchema.index({ created_user_id: 1, _id: -1 });
definitionSchema.index({ dispatch_state: 1, _id: 1 });
definitionSchema.index({ expires_at: 1 }, { expireAfterSeconds: 604800, name: 'expired_definition_retention' });

const notificationSchema = new Schema({
  user_id: userId,
  notification_id: { type: Schema.Types.ObjectId, ref: 'NotificationType', required: true },
  is_sent: { type: Boolean, default: false, required: true },
  is_viewed: { type: Boolean, default: false, required: true },
  expires_at: { type: Date, required: true },
  sent_at: Date,
  viewed_at: Date,
  next_attempt_at: { type: Date, required: true, default: Date.now },
  attempts: { type: Number, default: 0, min: 0 },
  delivery_lease_until: Date,
  delivery_lease_owner: String,
  fcm_accepted: { type: [String], default: [] },
  fcm_accepted_at: Date,
  fcm_retry_at: Date,
  fcm_attempts: { type: Number, default: 0 },
  fcm_last_error_code: String,
  push_accepted: { type: [String], default: [] },
  push_accepted_at: Date,
  push_retry_at: Date,
}, { timestamps: true, collection: 'Notification', strict: 'throw' });
notificationSchema.index({ expires_at: 1 }, { expireAfterSeconds: 604800, name: 'expired_notification_retention' });
notificationSchema.index({ notification_id: 1, user_id: 1 }, { unique: true });
notificationSchema.index({ user_id: 1, _id: -1 });
notificationSchema.index({ user_id: 1, is_viewed: 1, expires_at: 1 });
notificationSchema.index({ user_id: 1, is_sent: 1, next_attempt_at: 1, expires_at: 1 });

const groupSchema = new Schema({
  Group_Name: { type: String, required: true, trim: true, maxlength: 120 },
  created_user_id: userId,
  users_list: {
    type: [String], default: [],
    validate: {
      validator: (values: string[]) => values.length <= 10000 && new Set(values).size === values.length
        && values.every(v => v.length > 0 && v.length <= 128),
      message: 'Membership must contain at most 10000 unique, valid user IDs',
    },
  },
}, { timestamps: true, collection: 'Groups', strict: 'throw', optimisticConcurrency: true });
groupSchema.index({ created_user_id: 1, _id: -1 });
groupSchema.index({ users_list: 1 });

const pushSchema = new Schema({
  user_id: userId,
  endpoint: { type: String, required: true, unique: true },
  binding_hash: { type: String, required: true },
  keys: { p256dh: { type: String, required: true }, auth: { type: String, required: true } },
}, { timestamps: true, collection: 'Push_subscriptions', strict: 'throw' });
pushSchema.index({ user_id: 1 });
export const PushSubscription = mongoose.model('PushSubscription', pushSchema);

const fcmDeviceSchema = new Schema({
  user_id: userId,
  installation_id: { type: String, required: true, unique: true },
  platform: { type: String, enum: ['android'], required: true },
  registration_token: { type: String, required: true, select: false },
  token_hash: { type: String, required: true, unique: true },
  binding_hash: { type: String, required: true, select: false },
  // Persistent cooldown applies across notifications, not just one recipient row.
  next_attempt_at: { type: Date, default: Date.now },
}, { timestamps: true, collection: 'Fcm_devices', strict: 'throw' });
fcmDeviceSchema.index({ user_id: 1, platform: 1 });
export const FcmDevice = mongoose.model('FcmDevice', fcmDeviceSchema);

export const NotificationType = mongoose.model('NotificationType', definitionSchema);
export const Notification = mongoose.model('Notification', notificationSchema);
export const Group = mongoose.model('Group', groupSchema);
export type Definition = InferSchemaType<typeof definitionSchema> & { _id: mongoose.Types.ObjectId };
export type RecipientNotification = InferSchemaType<typeof notificationSchema> & { _id: mongoose.Types.ObjectId };

export async function initializeDatabase(uri: string): Promise<void> {
  mongoose.set('bufferCommands', false);
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000, maxPoolSize: 20, autoIndex: false });
  // Fail startup if the unique recipient index is unavailable. Do not accept traffic first.
  for (const model of [NotificationType, Notification, Group, PushSubscription, FcmDevice]) {
    await model.createCollection();
    await model.createIndexes();
  }
}
