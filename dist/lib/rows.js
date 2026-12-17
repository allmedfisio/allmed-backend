"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.mapPatient = mapPatient;
exports.mapDoctor = mapDoctor;
exports.mapTicket = mapTicket;
exports.mapWhatsappMessage = mapWhatsappMessage;
const dates_1 = require("./dates");
function mapPatient(row) {
    var _a;
    return {
        id: row.id,
        assigned_number: row.assigned_number,
        full_name: row.full_name,
        appointment_time: (0, dates_1.toLocalIso)(row.appointment_time),
        appointment_end: (0, dates_1.toLocalIso)(row.appointment_end),
        status: row.status,
        assigned_doctor_name: row.assigned_doctor_name,
        assigned_doctor_id: row.assigned_doctor_id,
        phone: row.phone,
        last_visit_date: (0, dates_1.toDateOnly)(row.last_visit_date),
        tax_code: row.tax_code,
        birth_date: (0, dates_1.toDateOnly)(row.birth_date),
        service: row.service,
        study: row.study,
        notes: row.notes,
        sms_optout: Boolean(row.sms_optout),
        is_provisional: Boolean(row.is_provisional),
        is_reminder: Boolean(row.is_reminder),
        medistudio_appointment_id: row.medistudio_appointment_id,
        medistudio_status: row.medistudio_status,
        medistudio_event: (_a = row.medistudio_event) !== null && _a !== void 0 ? _a : null,
        whatsapp_sent_at: (0, dates_1.toUtcIso)(row.whatsapp_sent_at),
    };
}
function mapDoctor(row) {
    var _a;
    return {
        id: row.id,
        name: row.name,
        study: row.study,
        last_patient: (_a = row.last_patient) !== null && _a !== void 0 ? _a : null,
        manual: Boolean(row.manual),
    };
}
function mapTicket(row) {
    let styleJson = {};
    try {
        const parsed = JSON.parse(row.style_json || "{}");
        if (parsed && typeof parsed === "object") {
            styleJson = parsed;
        }
    }
    catch (_a) {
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
function mapWhatsappMessage(row) {
    return {
        id: row.id,
        patient_name: row.patient_name,
        phone: row.phone,
        sent_at: (0, dates_1.toUtcIso)(row.sent_at),
        clicked_at: (0, dates_1.toUtcIso)(row.clicked_at),
    };
}
