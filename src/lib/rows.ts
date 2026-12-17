import { toDateOnly, toLocalIso, toUtcIso } from "./dates";

/** Forme restituite dal driver per le colonne di AllMedDB. */
export interface PatientRow {
  id: string;
  assigned_number: number | null;
  full_name: string;
  appointment_time: Date;
  appointment_end: Date | null;
  status: string;
  assigned_doctor_name: string | null;
  assigned_doctor_id: string | null;
  phone: string | null;
  last_visit_date: Date | null;
  tax_code: string | null;
  birth_date: Date | null;
  service: string | null;
  study: string | null;
  notes: string | null;
  sms_optout: boolean;
  is_provisional: boolean;
  is_reminder: boolean;
  medistudio_appointment_id: number | null;
  medistudio_patient_id: number | null;
  medistudio_doctor_id: number | null;
  medistudio_status: number | null;
  medistudio_event: "annullato" | "spostato" | null;
  whatsapp_sent_at: Date | null;
  updated_at?: Date;
}

/** Paziente come lo conosce il frontend (stesso contratto di Firestore). */
export interface PatientDto {
  id: string;
  assigned_number: number | null;
  full_name: string;
  appointment_time: string | null;
  appointment_end: string | null;
  status: string;
  assigned_doctor_name: string | null;
  assigned_doctor_id: string | null;
  phone: string | null;
  last_visit_date: string | null;
  tax_code: string | null;
  birth_date: string | null;
  service: string | null;
  study: string | null;
  notes: string | null;
  sms_optout: boolean;
  is_provisional: boolean;
  is_reminder: boolean;
  medistudio_appointment_id: number | null;
  medistudio_status: number | null;
  medistudio_event: "annullato" | "spostato" | null;
  whatsapp_sent_at: string | null;
}

export function mapPatient(row: PatientRow): PatientDto {
  return {
    id: row.id,
    assigned_number: row.assigned_number,
    full_name: row.full_name,
    appointment_time: toLocalIso(row.appointment_time),
    appointment_end: toLocalIso(row.appointment_end),
    status: row.status,
    assigned_doctor_name: row.assigned_doctor_name,
    assigned_doctor_id: row.assigned_doctor_id,
    phone: row.phone,
    last_visit_date: toDateOnly(row.last_visit_date),
    tax_code: row.tax_code,
    birth_date: toDateOnly(row.birth_date),
    service: row.service,
    study: row.study,
    notes: row.notes,
    sms_optout: Boolean(row.sms_optout),
    is_provisional: Boolean(row.is_provisional),
    is_reminder: Boolean(row.is_reminder),
    medistudio_appointment_id: row.medistudio_appointment_id,
    medistudio_status: row.medistudio_status,
    medistudio_event: row.medistudio_event ?? null,
    whatsapp_sent_at: toUtcIso(row.whatsapp_sent_at),
  };
}

export interface DoctorRow {
  id: string;
  name: string;
  study: string;
  last_patient: string | null;
  manual: boolean;
}

export interface DoctorDto {
  id: string;
  name: string;
  study: string;
  last_patient: string | null;
  manual: boolean;
}

export function mapDoctor(row: DoctorRow): DoctorDto {
  return {
    id: row.id,
    name: row.name,
    study: row.study,
    last_patient: row.last_patient ?? null,
    manual: Boolean(row.manual),
  };
}

export interface TicketRow {
  header_image_url: string;
  header_text: string;
  footer_text: string;
  promo_html: string;
  style_json: string;
}

export interface TicketDto {
  headerText: string;
  headerImageUrl: string;
  promoHtml: string;
  footerText: string;
  styleJson: { primaryColor?: string };
}

export function mapTicket(row: TicketRow): TicketDto {
  let styleJson: { primaryColor?: string } = {};
  try {
    const parsed = JSON.parse(row.style_json || "{}");
    if (parsed && typeof parsed === "object") {
      styleJson = parsed;
    }
  } catch {
    styleJson = {};
  }

  return {
    headerText: row.header_text,
    headerImageUrl: row.header_image_url,
    promoHtml: row.promo_html,
    footerText: row.footer_text,
    styleJson,
  };
}

export interface WhatsappMessageRow {
  id: string;
  patient_name: string;
  phone: string;
  sent_at: Date;
  clicked_at: Date | null;
}

export interface WhatsappMessageDto {
  id: string;
  patient_name: string;
  phone: string;
  sent_at: string | null;
  clicked_at: string | null;
}

export function mapWhatsappMessage(
  row: WhatsappMessageRow,
): WhatsappMessageDto {
  return {
    id: row.id,
    patient_name: row.patient_name,
    phone: row.phone,
    sent_at: toUtcIso(row.sent_at),
    clicked_at: toUtcIso(row.clicked_at),
  };
}
