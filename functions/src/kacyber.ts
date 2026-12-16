import { createHash } from "node:crypto"
import { getAuth } from "firebase-admin/auth"
import { FieldValue, getFirestore } from "firebase-admin/firestore"
import { logger } from "firebase-functions"
import { defineSecret } from "firebase-functions/params"
import { onRequest, type Request } from "firebase-functions/v2/https"
import type { Response } from "express"

const appIdSecret = defineSecret("KACYBER_APP_ID")
const apiKeySecret = defineSecret("KACYBER_API_KEY")
const secrets = [appIdSecret, apiKeySecret]
const workspaceId = "ws_Vv8hNHNb11TIlHTkkhmgBW6us502"
const apiUrl = "https://kacyberpay.com/api/v1/whatsapp/messages"
const allowedOrigins = new Set(["http://localhost:3000", "https://crm-companion.mercurycomputerslimited.com"])

type ReminderKind = "overdue" | "acknowledgement" | "missing_details"
type ReminderAudience = "customer" | "handler"

class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message) }
}

const options = {
  region: "us-central1",
  memory: "256MiB" as const,
  timeoutSeconds: 30,
  maxInstances: 10,
  serviceAccount: "ledger-ai-functions@ledger-ai-d1931.iam.gserviceaccount.com",
  secrets,
  cors: [...allowedOrigins],
}

function credentials() {
  const appId = appIdSecret.value().trim()
  const apiKey = apiKeySecret.value().trim()
  if (!appId || !apiKey) throw new HttpError(503, "KACYBER_NOT_CONFIGURED", "KaCyber WhatsApp credentials are not configured.")
  return { appId, apiKey }
}

async function actor(request: Request, page: "integrations" | "follow-ups", requireOperational: boolean) {
  const authorization = request.get("authorization") || ""
  if (!authorization.startsWith("Bearer ")) throw new HttpError(401, "AUTH_REQUIRED", "Authentication is required.")
  let user
  try { user = await getAuth().verifyIdToken(authorization.slice(7)) } catch { throw new HttpError(401, "AUTH_REQUIRED", "Authentication session is invalid or expired.") }
  const member = await getFirestore().doc(`workspaces/${workspaceId}/members/${user.uid}`).get()
  const data = member.data()
  const fixedSuperAdmin = data?.role === "super_admin" && user.uid === "Vv8hNHNb11TIlHTkkhmgBW6us502"
  const operationalRole = fixedSuperAdmin || data?.role === "admin" || data?.role === "developer"
  const hasPage = fixedSuperAdmin || (Array.isArray(data?.pageAccess) && data.pageAccess.includes(page))
  if (!member.exists || data?.status !== "active" || (requireOperational && !operationalRole) || !hasPage) {
    throw new HttpError(403, "WORKSPACE_FORBIDDEN", "You do not have permission to send follow-ups.")
  }
  return user
}

function phone(value: unknown, audience: ReminderAudience) {
  const digits = typeof value === "string" ? value.replace(/\D/g, "") : ""
  const normalized = digits.startsWith("0") ? `256${digits.slice(1)}` : digits
  if (!/^256\d{9}$/.test(normalized)) throw new HttpError(400, "INVALID_PHONE", `The ${audience} needs a valid Uganda phone number.`)
  return normalized
}

function text(value: unknown) { return typeof value === "string" && value.trim() ? value.trim() : null }

function reminder(invoice: FirebaseFirestore.DocumentData, kind: ReminderKind, audience: ReminderAudience) {
  const normalized = invoice.normalized || {}
  const number = text(normalized.invoiceNumber) || "your invoice"
  const customer = text(normalized.customerName) || text(normalized.vendorName)
  const greeting = customer ? `Hello ${customer}, ` : "Hello, "
  const amount = typeof normalized.total?.amount === "number" ? normalized.total.amount : null
  const currency = text(normalized.total?.currency) || "UGX"
  const amountText = amount == null ? "" : ` for ${currency} ${amount.toLocaleString("en-US", { maximumFractionDigits: 2 })}`
  if (audience === "handler") {
    const handler = text(normalized.handlerName)
    const handlerGreeting = handler ? `Hello ${handler}, ` : "Hello, "
    const customerText = customer ? ` for ${customer}` : ""
    if (kind === "overdue") return `${handlerGreeting}invoice ${number}${customerText}${amountText} is overdue. Please follow up with the customer and update the payment status. Mercury Computers Limited.`
    if (kind === "acknowledgement") return `${handlerGreeting}invoice ${number}${customerText} is awaiting finance review. Please monitor it and provide any information the finance team requests. Mercury Computers Limited.`
    return `${handlerGreeting}invoice ${number}${customerText} is missing required details. Please provide the missing information so processing can continue. Mercury Computers Limited.`
  }
  if (kind === "overdue") return `${greeting}invoice ${number}${amountText} is past its due date. Please confirm the payment status. Thank you, Mercury Computers Limited.`
  if (kind === "acknowledgement") return `${greeting}we received invoice ${number}. Our finance team is reviewing it and will confirm once approved. Thank you, Mercury Computers Limited.`
  return `${greeting}while processing invoice ${number}, some required details were missing. Please share an updated copy when convenient. Thank you, Mercury Computers Limited.`
}

function eligible(invoice: FirebaseFirestore.DocumentData, kind: ReminderKind) {
  if (kind === "overdue") {
    const dueDate = text(invoice.normalized?.dueDate)
    return invoice.status === "verified" && invoice.payment?.status !== "paid" && Boolean(dueDate && dueDate < new Date().toISOString().slice(0, 10))
  }
  if (kind === "acknowledgement") return invoice.status === "needs_review"
  const missingIdentity = !text(invoice.normalized?.customerName) && !text(invoice.normalized?.vendorName)
  return ["needs_review", "verified"].includes(invoice.status) && (missingIdentity || !text(invoice.normalized?.invoiceNumber))
}

function fail(response: Response, error: unknown) {
  if (error instanceof HttpError) { response.status(error.status).json({ error: { code: error.code, message: error.message } }); return }
  logger.error("KaCyber WhatsApp request failed", { error: error instanceof Error ? error.message : "Unknown error" })
  response.status(500).json({ error: { code: "INTERNAL_ERROR", message: "The WhatsApp reminder could not be sent." } })
}

export const kacyberStatus = onRequest(options, async (request, response) => {
  if (request.method !== "GET") { response.status(405).json({ error: { code: "METHOD_NOT_ALLOWED", message: "GET is required." } }); return }
  try {
    await actor(request, "integrations", false)
    let configured = true
    try { credentials() } catch (error) { if (error instanceof HttpError && error.code === "KACYBER_NOT_CONFIGURED") configured = false; else throw error }
    response.setHeader("Cache-Control", "no-store")
    response.json({ configured, provider: "kacyber", channel: "whatsapp" })
  } catch (error) { fail(response, error) }
})

export const sendKacyberReminder = onRequest(options, async (request, response) => {
  if (request.method !== "POST") { response.status(405).json({ error: { code: "METHOD_NOT_ALLOWED", message: "POST is required." } }); return }
  try {
    const user = await actor(request, "follow-ups", true)
    if (request.body?.workspaceId !== workspaceId) throw new HttpError(403, "WORKSPACE_FORBIDDEN", "This organisation workspace is not available.")
    const invoiceId = typeof request.body?.invoiceId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(request.body.invoiceId) ? request.body.invoiceId : null
    const kind = request.body?.kind as ReminderKind
    const audience = (request.body?.audience || "customer") as ReminderAudience
    if (!invoiceId || !["overdue", "acknowledgement", "missing_details"].includes(kind) || !["customer", "handler"].includes(audience)) throw new HttpError(400, "INVALID_REMINDER", "The reminder request is invalid.")

    const db = getFirestore()
    const invoice = await db.doc(`workspaces/${workspaceId}/invoices/${invoiceId}`).get()
    if (!invoice.exists) throw new HttpError(404, "INVOICE_NOT_FOUND", "The invoice was not found.")
    const data = invoice.data()!
    if (!eligible(data, kind)) throw new HttpError(409, "REMINDER_NOT_APPLICABLE", "This follow-up no longer applies to the invoice.")
    const recipient = phone(audience === "handler" ? data.normalized?.handlerPhone : data.normalized?.customerPhone, audience)
    const message = reminder(data, kind, audience)
    // Preserve existing customer IDs so previously accepted sends remain idempotent.
    const sendId = audience === "customer" ? `${invoiceId}_${kind}` : `${invoiceId}_${kind}_handler`
    const sendRef = db.doc(`workspaces/${workspaceId}/reminders/${sendId}`)
    const previous = await sendRef.get()
    if (previous.exists && ["accepted", "sent", "delivered", "read"].includes(previous.data()?.status)) {
      response.json({ duplicate: true, id: sendId, ...previous.data() })
      return
    }

    const { appId, apiKey } = credentials()
    const idempotencyKey = createHash("sha256").update(`${workspaceId}:${sendId}`).digest("hex")
    const providerResponse = await fetch(apiUrl, {
      method: "POST",
      headers: { "X-app-id": appId, "X-API-Key": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ to: recipient, type: "text", text: message, idempotencyKey }),
    })
    const providerBody = await providerResponse.json().catch(() => ({})) as Record<string, unknown>
    if (!providerResponse.ok) {
      const providerMessage = typeof providerBody.message === "string" ? providerBody.message : "KaCyber rejected the reminder."
      throw new HttpError(providerResponse.status, "KACYBER_SEND_FAILED", providerMessage)
    }

    const record = {
      provider: "kacyber", channel: "whatsapp", invoiceId, kind, audience, recipient,
      message, status: typeof providerBody.status === "string" ? providerBody.status : "accepted",
      providerMessageId: typeof providerBody.messageId === "string" ? providerBody.messageId : null,
      providerReference: typeof providerBody.kacyberReference === "string" ? providerBody.kacyberReference : null,
      fee: typeof providerBody.fee === "number" ? providerBody.fee : null,
      currency: typeof providerBody.currency === "string" ? providerBody.currency : null,
      sentBy: user.uid, sentAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    }
    await sendRef.set(record, { merge: true })
    await sendRef.collection("events").add({ type: "reminder_accepted", actorId: user.uid, createdAt: FieldValue.serverTimestamp(), metadata: { status: record.status, providerReference: record.providerReference } })
    response.setHeader("Cache-Control", "no-store")
    response.status(201).json({ id: sendId, ...record, sentAt: new Date().toISOString(), updatedAt: new Date().toISOString() })
  } catch (error) { fail(response, error) }
})
