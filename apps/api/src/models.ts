import mongoose, { Schema, Types } from 'mongoose';
import { ROLES, type Role } from '@agentflow/shared';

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
