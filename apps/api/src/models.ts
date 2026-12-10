import mongoose, { Schema, Types } from 'mongoose';
import {
  AGENT_STATUSES, MESSAGE_ROLES, MESSAGE_STATUSES, PROVIDER_NAMES, ROLES,
  type AgentStatus, type MessageRole, type MessageStatus, type ProviderName, type Role,
} from '@agentflow/shared';

export interface UserDoc {
  _id: Types.ObjectId; name: string; email: string; passwordHash: string;
  createdAt: Date; updatedAt: Date;
}
export interface OrganizationDoc {
  _id: Types.ObjectId; name: string; slug: string; createdBy: Types.ObjectId;
  createdAt: Date; updatedAt: Date;
}
export interface MembershipDoc {
  _id: Types.ObjectId; organizationId: Types.ObjectId; userId: Types.ObjectId; role: Role;
  createdAt: Date; updatedAt: Date;
}
export interface RefreshTokenDoc {
  _id: Types.ObjectId; userId: Types.ObjectId; organizationId?: Types.ObjectId;
  tokenHash: string; familyId: string; expiresAt: Date;
  revokedAt?: Date; replacedByTokenHash?: string; createdAt: Date; updatedAt: Date;
}

const userSchema = new Schema<UserDoc>({
  name: { type: String, required: true, trim: true, maxlength: 120 },
  email: { type: String, required: true, trim: true, lowercase: true, unique: true, index: true },
  passwordHash: { type: String, required: true, select: false },
}, { timestamps: true });

const organizationSchema = new Schema<OrganizationDoc>({
  name: { type: String, required: true, trim: true, maxlength: 120 },
  slug: { type: String, required: true, trim: true, lowercase: true, unique: true, index: true },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
}, { timestamps: true });

const membershipSchema = new Schema<MembershipDoc>({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  role: { type: String, enum: ROLES, required: true, default: 'member' },
}, { timestamps: true });
// One membership per user per organization; tenant-scoped lookups by org first.
membershipSchema.index({ organizationId: 1, userId: 1 }, { unique: true });
membershipSchema.index({ userId: 1, organizationId: 1 });
membershipSchema.index({ organizationId: 1, role: 1 });

const refreshTokenSchema = new Schema<RefreshTokenDoc>({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization' },
  tokenHash: { type: String, required: true, unique: true, index: true },
  familyId: { type: String, required: true, index: true },
  expiresAt: { type: Date, required: true },
  revokedAt: { type: Date },
  replacedByTokenHash: { type: String },
}, { timestamps: true });
// TTL: Mongo removes expired refresh-token records automatically.
refreshTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const UserModel = (mongoose.models.User as mongoose.Model<UserDoc>) || mongoose.model<UserDoc>('User', userSchema);
export const OrganizationModel = (mongoose.models.Organization as mongoose.Model<OrganizationDoc>) || mongoose.model<OrganizationDoc>('Organization', organizationSchema);
export const MembershipModel = (mongoose.models.Membership as mongoose.Model<MembershipDoc>) || mongoose.model<MembershipDoc>('Membership', membershipSchema);
export const RefreshTokenModel = (mongoose.models.RefreshToken as mongoose.Model<RefreshTokenDoc>) || mongoose.model<RefreshTokenDoc>('RefreshToken', refreshTokenSchema);

/* ------------------------------------------------------------- Phase 2 */
export interface AgentDoc {
  _id: Types.ObjectId; organizationId: Types.ObjectId; ownerId: Types.ObjectId;
  name: string; description: string; instructions: string;
  provider: ProviderName; model: string; temperature: number; maxOutputTokens: number;
  status: AgentStatus; metadata: Record<string, unknown>;
  createdAt: Date; updatedAt: Date;
}
export interface ConversationDoc {
  _id: Types.ObjectId; organizationId: Types.ObjectId; agentId: Types.ObjectId; ownerId: Types.ObjectId;
  title: string; createdAt: Date; updatedAt: Date;
}
export interface MessageDoc {
  _id: Types.ObjectId; organizationId: Types.ObjectId; agentId: Types.ObjectId;
  conversationId: Types.ObjectId; role: MessageRole; content: string; status: MessageStatus;
  provider?: ProviderName; model?: string;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  createdAt: Date; updatedAt: Date;
}

const agentSchema = new Schema<AgentDoc>({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  description: { type: String, default: '', maxlength: 2000 },
  instructions: { type: String, default: '', maxlength: 8000 },
  provider: { type: String, enum: PROVIDER_NAMES, required: true },
  model: { type: String, required: true, maxlength: 128 },
  temperature: { type: Number, required: true, min: 0, max: 2, default: 0.7 },
  maxOutputTokens: { type: Number, required: true, min: 1, max: 8192, default: 1024 },
  status: { type: String, enum: AGENT_STATUSES, required: true, default: 'active' },
  metadata: { type: Schema.Types.Mixed, default: {} },
}, { timestamps: true });
// Tenant-first compound indexes: every agent query is organization-scoped.
agentSchema.index({ organizationId: 1, createdAt: -1 });
agentSchema.index({ organizationId: 1, status: 1, createdAt: -1 });
agentSchema.index({ organizationId: 1, provider: 1, createdAt: -1 });
agentSchema.index({ organizationId: 1, ownerId: 1 });

const conversationSchema = new Schema<ConversationDoc>({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  agentId: { type: Schema.Types.ObjectId, ref: 'Agent', required: true },
  ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  title: { type: String, required: true, trim: true, maxlength: 200 },
}, { timestamps: true });
conversationSchema.index({ organizationId: 1, agentId: 1, ownerId: 1, updatedAt: -1 });
conversationSchema.index({ organizationId: 1, ownerId: 1, updatedAt: -1 });

const messageSchema = new Schema<MessageDoc>({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  agentId: { type: Schema.Types.ObjectId, ref: 'Agent', required: true },
  conversationId: { type: Schema.Types.ObjectId, ref: 'Conversation', required: true },
  role: { type: String, enum: MESSAGE_ROLES, required: true },
  content: { type: String, default: '' },
  status: { type: String, enum: MESSAGE_STATUSES, required: true, default: 'complete' },
  provider: { type: String, enum: PROVIDER_NAMES },
  model: { type: String, maxlength: 128 },
  usage: {
    type: new Schema({
      inputTokens: Number, outputTokens: Number, totalTokens: Number,
    }, { _id: false }),
    default: undefined,
  },
}, { timestamps: true });
messageSchema.index({ organizationId: 1, conversationId: 1, createdAt: 1 });
messageSchema.index({ organizationId: 1, agentId: 1 });

export const AgentModel = (mongoose.models.Agent as mongoose.Model<AgentDoc>) || mongoose.model<AgentDoc>('Agent', agentSchema);
export const ConversationModel = (mongoose.models.Conversation as mongoose.Model<ConversationDoc>) || mongoose.model<ConversationDoc>('Conversation', conversationSchema);
export const MessageModel = (mongoose.models.Message as mongoose.Model<MessageDoc>) || mongoose.model<MessageDoc>('Message', messageSchema);
