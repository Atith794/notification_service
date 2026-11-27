import { z } from 'zod';
export const objectId = z.string().regex(/^[a-fA-F0-9]{24}$/, 'Expected a MongoDB ObjectId');
export const userId = z.string().min(1).max(128).refine(v => v.trim() === v && !/[\x00-\x1f]/.test(v), 'Invalid user ID');
export const definitionBody = z.object({
  description: z.string().trim().min(1).max(1000),
  title: z.string().trim().min(1).max(160),
  message: z.string().trim().min(1).max(5000),
  expiration_time: z.number().int().min(1).max(2592000),
  type: z.enum(['Group', 'Individual', 'General']),
  users_list: z.array(userId).min(1).max(10000).transform(ids => [...new Set(ids)]).optional(),
}).strict().refine(body => body.users_list === undefined || body.type === 'General', {
  message: 'users_list is supported only for General definitions', path: ['users_list'],
});
export const dispatchBody = z.union([
  z.object({ user_id: userId }).strict(),
  z.object({ group_id: objectId }).strict(),
  z.object({}).strict(),
]);
export const createGroupBody = z.object({
  Group_Name: z.string().trim().min(1).max(120),
  users_list: z.array(userId).max(10000).default([]),
}).strict();
export const membershipBody = z.object({
  add: z.array(userId).max(10000).default([]),
  remove: z.array(userId).max(10000).default([]),
}).strict().refine(v => !v.add.some(id => v.remove.includes(id)), 'The same user cannot be added and removed');
export const pageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(30),
  before: objectId.optional(),
});
export const inboxQuery = pageQuery.extend({ unread: z.enum(['true', 'false']).default('false') });
export const viewBody = z.object({ id: objectId }).strict();
