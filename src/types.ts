/**
 * Shared types and Zod schemas for the BrainSAIT browser automation service.
 * All responses are structured (no raw HTML), minimized for PHI compliance.
 */

import { z } from 'zod';

// ── Request schemas ───────────────────────────────────────────────────────────

export const OracleLoginRequest = z.object({
  branch: z.string().min(1),         // e.g. "riyadh"
  username: z.string().min(1),
  password: z.string().min(1),
  sessionId: z.string().optional(),  // reuse existing session if provided
});
export type OracleLoginRequest = z.infer<typeof OracleLoginRequest>;

export const OraclePatientSearchRequest = z.object({
  sessionId: z.string().min(1),
  query: z.string().min(1),          // MRN or patient name
  branch: z.string().min(1),
});
export type OraclePatientSearchRequest = z.infer<typeof OraclePatientSearchRequest>;

export const OracleAppointmentsRequest = z.object({
  sessionId: z.string().min(1),
  patientId: z.string().optional(),
  date: z.string().optional(),       // YYYY-MM-DD
  branch: z.string().min(1),
});
export type OracleAppointmentsRequest = z.infer<typeof OracleAppointmentsRequest>;

export const NphiesEligibilityRequest = z.object({
  sessionId: z.string().min(1),
  memberId: z.string().min(1),
  insurerId: z.string().optional(),
  nationalId: z.string().optional(),
});
export type NphiesEligibilityRequest = z.infer<typeof NphiesEligibilityRequest>;

export const NphiesClaimStatusRequest = z.object({
  sessionId: z.string().min(1),
  claimId: z.string().min(1),
});
export type NphiesClaimStatusRequest = z.infer<typeof NphiesClaimStatusRequest>;

export const NphiesPreauthRequest = z.object({
  sessionId: z.string().min(1),
  patientId: z.string().min(1),
  diagnosis: z.array(z.string()),
  procedures: z.array(z.string()),
  clinician: z.string().optional(),
});
export type NphiesPreauthRequest = z.infer<typeof NphiesPreauthRequest>;

// ── Response schemas ──────────────────────────────────────────────────────────

export interface SessionInfo {
  sessionId: string;
  portal: 'oracle' | 'nphies';
  branch?: string;
  status: 'active' | 'expired' | 'error';
  createdAt: number;
  lastUsedAt: number;
  ttlSeconds: number;
}

export interface PatientSummary {
  /** Internal portal patient ID — not a national ID */
  patientId: string;
  mrn: string;
  /** First 2 chars of first name + last name only — PHI minimized */
  nameInitials: string;
  gender: string;
  dateOfBirth: string;  // YYYY-MM-DD
  ward?: string;
  attendingPhysician?: string;
}

export interface Appointment {
  appointmentId: string;
  dateTime: string;       // ISO 8601
  type: string;
  status: string;
  department: string;
  clinician: string;
}

export interface EligibilityResult {
  eligible: boolean;
  memberId: string;
  plan?: string;
  network?: string;
  effectiveDate?: string;
  expiryDate?: string;
  deductible?: number;
  copay?: number;
  notes?: string;
}

export interface ClaimStatusResult {
  claimId: string;
  status: string;
  adjudicationDate?: string;
  approved?: number;
  denied?: number;
  pendingReason?: string;
}

export interface PreauthResult {
  referenceId: string;
  status: 'submitted' | 'approved' | 'denied' | 'pending';
  responseDate?: string;
  notes?: string;
}

export interface PortalError {
  code: 'SESSION_EXPIRED' | 'LOGIN_FAILED' | 'ELEMENT_NOT_FOUND' | 'PORTAL_ERROR' | 'TIMEOUT';
  message: string;
}
