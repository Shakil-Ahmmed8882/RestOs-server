import { Request, Response } from "express";
import { paymentService } from "./payment.service";

// Resolve a callback redirect target. Prefer the dedicated env var; fall back
// to CLIENT_URL + path, then to localhost for dev.
function buildRedirect(envKey: string, fallbackPath: string): string {
  const direct = process.env[envKey];
  if (direct) return direct;
  const base = process.env.CLIENT_URL || "http://localhost:3000";
  return `${base}${fallbackPath}`;
}

// Append transactionId to a URL, honoring whether it already has a query string.
function withTxn(url: string, tranId: unknown): string {
  if (!tranId) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}transactionId=${encodeURIComponent(String(tranId))}`;
}

// SSLCommerz calls the success/fail/cancel URLs via POST from a browser form
// submission inside an iframe/popup. A 302 alone does NOT navigate the top
// browser window — the redirect happens inside the SSLCommerz iframe. Return
// an HTML page that breaks out of the iframe and navigates the parent window.
function sendClientRedirect(res: Response, target: string) {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.status(200).send(`<!doctype html>
<html><head>
<meta http-equiv="refresh" content="0;url=${target}">
<title>Redirecting…</title>
</head><body>
<script>
  // Break out of any SSLCommerz iframe and navigate the top window
  try { window.top.location.href = ${JSON.stringify(target)}; }
  catch (e) { window.location.href = ${JSON.stringify(target)}; }
</script>
<p>Redirecting to <a href="${target}">${target}</a>…</p>
</body></html>`);
}

export const paymentControllers = {
  // Initiate payment
  async handleInitiatePayment(req: Request, res: Response) {
    try {
      const { orderId, orderIds, provider } = req.body;
      const userId = (req.user as any)?.userId || (req.user as any)?._id;

      if (!userId) {
        res.status(401).json({
          success: false,
          message: "User not authenticated",
        });
        return;
      }

      const result = await paymentService.initiatePayment(
        { orderId, orderIds, provider },
        userId
      );

      res.status(200).json({
        success: true,
        message: "Payment initiated successfully",
        data: result,
      });
    } catch (error: any) {
      const message = String(error?.message ?? "Payment initiation failed");
      const statusCode = message.startsWith("Payment provider unavailable:") ? 503 : 400;
      res.status(statusCode).json({
        success: false,
        message: message.replace(/^Payment provider unavailable:\s*/, ""),
      });
    }
  },

  async handleBkashCallback(req: Request, res: Response) {
    const paymentId = typeof req.query.paymentID === "string" ? req.query.paymentID : undefined;
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    try {
      const transactionId = await paymentService.handleBkashCallback(paymentId, status);
      const base = process.env.CLIENT_URL || "http://localhost:3000";
      const target = transactionId
        ? `${base}/payment-success?transactionId=${encodeURIComponent(transactionId)}`
        : status?.toLowerCase() === "cancel" ? `${base}/payment-cancelled` : `${base}/payment-failed`;
      res.redirect(302, target);
    } catch (error: any) {
      const target = `${process.env.CLIENT_URL || "http://localhost:3000"}/payments/error?variant=failed`;
      res.redirect(302, target);
    }
  },

  // Demo mock payment — instant success, no gateway
  async handleMockPay(req: Request, res: Response) {
    if (process.env.NODE_ENV !== "development" && process.env.ENABLE_MOCK_PAYMENTS !== "true") {
      res.status(404).json({ success: false, message: "Not found" });
      return;
    }
    try {
      const { orderId, orderIds } = req.body;
      const userId = (req.user as any)?.userId || (req.user as any)?._id;

      if (!userId) {
        res.status(401).json({
          success: false,
          message: "User not authenticated",
        });
        return;
      }

      const result = await paymentService.mockPay(
        { orderId, orderIds },
        userId
      );

      res.status(200).json({
        success: true,
        message: "Mock payment completed",
        data: result,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  },

  // Payment success callback from SSLCommerz (POST in production, GET for manual tests).
  async handlePaymentSuccess(req: Request, res: Response) {
    const successUrl = buildRedirect("CLIENT_SUCCESS_URL", "/payments/success");
    const failUrl = buildRedirect("CLIENT_FAILED_URL", "/payments/error?variant=failed");
    const verificationUrl = buildRedirect(
      "CLIENT_VERIFICATION_URL",
      "/payments/error?variant=verification"
    );
    let transactionId: string | undefined;
    try {
      const src = { ...(req.query as any), ...(req.body as any) };
      const { tran_id, val_id } = src;
      transactionId = typeof tran_id === "string" ? tran_id : undefined;
      if (!transactionId || typeof val_id !== "string" || !val_id) {
        throw new Error("Payment callback is missing transaction validation data");
      }

      await paymentService.verifyPayment(transactionId, val_id);
      const target = withTxn(successUrl, transactionId);
      sendClientRedirect(res, target);
    } catch (error: any) {
      console.error("[payment/success] verification failed:", error?.message);
      if (transactionId) {
        await paymentService.markVerificationPending(transactionId).catch(() => undefined);
      }
      sendClientRedirect(res, withTxn(verificationUrl, transactionId));
    }
  },

  // Payment failure callback from SSL Commerz
  async handlePaymentFail(req: Request, res: Response) {
    const failUrl = buildRedirect("CLIENT_FAILED_URL", "/payments/error?variant=failed");
    try {
      const src = { ...(req.query as any), ...(req.body as any) };
      const { tran_id } = src;

      console.log("[payment/fail] hit", { method: req.method, tran_id });

      await paymentService.handlePaymentFailure(tran_id as string);
      const target = withTxn(failUrl, tran_id);
      console.log("[payment/fail] redirecting to", target);
      sendClientRedirect(res, target);
    } catch (error: any) {
      console.log("[payment/fail] error:", error?.message);
      sendClientRedirect(res, failUrl);
    }
  },

  // Payment cancellation callback from SSL Commerz
  async handlePaymentCancel(req: Request, res: Response) {
    const cancelUrl = buildRedirect("CLIENT_CANCELLED_URL", "/payments/error?variant=cancelled");
    try {
      const src = { ...(req.query as any), ...(req.body as any) };
      const { tran_id } = src;

      console.log("[payment/cancel] hit", { method: req.method, tran_id });

      await paymentService.handlePaymentCancellation(tran_id as string);
      const target = withTxn(cancelUrl, tran_id);
      console.log("[payment/cancel] redirecting to", target);
      sendClientRedirect(res, target);
    } catch (error: any) {
      console.log("[payment/cancel] error:", error?.message);
      sendClientRedirect(res, cancelUrl);
    }
  },

  // IPN (Instant Payment Notification) handler
  async handleIPN(req: Request, res: Response) {
    try {
      const { tran_id, val_id, status } = req.body;

      if (status === "VALID" || status === "VALIDATED") {
        const result = await paymentService.verifyPayment(tran_id, val_id);
        res.status(200).json(result);
      } else {
        res.status(400).json({
          success: false,
          message: "Payment validation failed",
        });
      }
    } catch (error: any) {
      res.status(500).json({
        success: false,
        message: error.message,
      });
    }
  },

  // Get payment history
  async handleGetPaymentHistory(req: Request, res: Response) {
    try {
      const userId = (req.user as any)?.userId || (req.user as any)?._id;
      const requestedPage = Number.parseInt(req.query.page as string, 10);
      const requestedLimit = Number.parseInt(req.query.limit as string, 10);
      const page = Number.isFinite(requestedPage) && requestedPage > 0 ? requestedPage : 1;
      const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(requestedLimit, 100)
        : 10;

      if (!userId) {
        res.status(401).json({
          success: false,
          message: "User not authenticated",
        });
        return;
      }

      const result = await paymentService.getPaymentHistory(userId, page, limit);

      res.status(200).json({
        message: "Payment history retrieved successfully",
        ...result,
      });
    } catch (error: any) {
      res.status(500).json({
        success: false,
        message: error.message,
      });
    }
  },

  async handleGetPaymentSummary(req: Request, res: Response) {
    try {
      const userId = (req.user as any)?.userId || (req.user as any)?._id;
      if (!userId) {
        res.status(401).json({ success: false, message: "User not authenticated" });
        return;
      }
      const data = await paymentService.getPaymentSummary(String(userId));
      res.status(200).json({ success: true, data });
    } catch (error: any) {
      res.status(500).json({ success: false, message: error.message });
    }
  },

  // Get payment details
  async handleGetPaymentDetails(req: Request, res: Response) {
    try {
      const { paymentId } = req.params;
      const userId = (req.user as any)?.userId || (req.user as any)?._id;
      if (!userId) {
        res.status(401).json({ success: false, message: "User not authenticated" });
        return;
      }

      const result = await paymentService.getPaymentDetails(paymentId, String(userId));

      res.status(200).json({
        message: "Payment details retrieved successfully",
        ...result,
      });
    } catch (error: any) {
      res.status(404).json({
        success: false,
        message: error.message,
      });
    }
  },
};
