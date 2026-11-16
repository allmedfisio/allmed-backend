"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.isHexColor = isHexColor;
exports.sanitizePlainText = sanitizePlainText;
exports.sanitizePromoHtml = sanitizePromoHtml;
const sanitize_html_1 = __importDefault(require("sanitize-html"));
const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
function isHexColor(value) {
    return typeof value === "string" && HEX_COLOR.test(value);
}
/** Rimuove qualsiasi markup: i campi testo del ticket non devono contenere HTML. */
function sanitizePlainText(value) {
    return (0, sanitize_html_1.default)(value, {
        allowedTags: [],
        allowedAttributes: {},
    }).trim();
}
/**
 * Sanitizza l'HTML promozionale del ticket.
 * Whitelist ristretta: niente script, iframe, form, handler inline o URL non HTTPS.
 */
function sanitizePromoHtml(value) {
    return (0, sanitize_html_1.default)(value, {
        allowedTags: [
            "p",
            "br",
            "strong",
            "b",
            "em",
            "i",
            "u",
            "s",
            "ul",
            "ol",
            "li",
            "h1",
            "h2",
            "h3",
            "h4",
            "span",
            "div",
            "a",
            "img",
            "blockquote",
        ],
        allowedAttributes: {
            a: ["href", "title", "target", "rel"],
            img: ["src", "alt", "title", "width", "height"],
            span: ["style"],
            div: ["style"],
            p: ["style"],
            h1: ["style"],
            h2: ["style"],
            h3: ["style"],
            h4: ["style"],
            li: ["style"],
        },
        allowedStyles: {
            "*": {
                color: [/^#[0-9a-fA-F]{3,8}$/, /^rgba?\([\d\s.,%]+\)$/],
                "background-color": [/^#[0-9a-fA-F]{3,8}$/, /^rgba?\([\d\s.,%]+\)$/],
                "font-size": [/^\d{1,3}(?:\.\d+)?(?:px|em|rem|%)$/],
                "font-weight": [/^(?:normal|bold|[1-9]00)$/],
                "font-style": [/^(?:normal|italic)$/],
                "text-align": [/^(?:left|right|center|justify)$/],
                "text-decoration": [/^(?:none|underline|line-through)$/],
                margin: [/^[\d.\s]+(?:px|em|rem|%)?$/],
                padding: [/^[\d.\s]+(?:px|em|rem|%)?$/],
            },
        },
        allowedSchemes: ["https", "mailto", "tel"],
        allowedSchemesByTag: { img: ["https"] },
        allowProtocolRelative: false,
        transformTags: {
            a: (tagName, attribs) => ({
                tagName,
                attribs: Object.assign(Object.assign({}, attribs), { rel: "noopener noreferrer", target: "_blank" }),
            }),
        },
    });
}
