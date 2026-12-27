import { NextRequest, NextResponse } from "next/server";
import { handleXhsLiteCommand } from "@/lib/xhs-lite/engine";

export const runtime = "nodejs";

function corsHeaders(origin = "*") {
    return {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, x-xhs-cookie, x-xhs-platform",
        "Cache-Control": "no-store",
    };
}

export async function OPTIONS(req: NextRequest) {
    const origin = req.headers.get("origin") || "*";
    return new NextResponse(null, { status: 204, headers: corsHeaders(origin) });
}

export async function GET(
    req: NextRequest,
    { params }: { params: Promise<{ command: string }> },
) {
    const origin = req.headers.get("origin") || "*";
    const { command } = await params;
    const cleanCommand = command.replace(/\/+$/, "");
    if (cleanCommand === "health") {
        const res = await handleXhsLiteCommand("health", {}, "");
        return NextResponse.json(res, { status: 200, headers: corsHeaders(origin) });
    }
    return NextResponse.json({ error: "Method not allowed" }, { status: 405, headers: corsHeaders(origin) });
}

export async function POST(
    req: NextRequest,
    { params }: { params: Promise<{ command: string }> },
) {
    const origin = req.headers.get("origin") || "*";
    const { command } = await params;
    const cleanCommand = command.replace(/\/+$/, "");
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const cookie = (req.headers.get("x-xhs-cookie") || (typeof body.cookie === "string" ? body.cookie : "")).trim();
    const platform = req.headers.get("x-xhs-platform") || (typeof body.platform === "string" ? body.platform : "auto");

    try {
        const result = await handleXhsLiteCommand(cleanCommand, body, cookie, { platform });
        if (result === null) {
            return NextResponse.json({ error: `Unknown XHS command: ${cleanCommand}` }, { status: 404, headers: corsHeaders(origin) });
        }
        const status = typeof result.http_status === "number" && result.http_status >= 400
            ? (result.http_status === 406 ? 200 : result.http_status)
            : 200;
        return NextResponse.json(result, { status, headers: corsHeaders(origin) });
    } catch (err) {
        return NextResponse.json(
            { success: false, error: err instanceof Error ? err.message : String(err) },
            { status: 500, headers: corsHeaders(origin) },
        );
    }
}
