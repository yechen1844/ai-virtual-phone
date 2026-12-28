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
    if (cleanCommand === "resolve") {
        const target = req.nextUrl.searchParams.get("url")?.trim() || "";
        if (!target) {
            return NextResponse.json({ error: "Missing url" }, { status: 400, headers: corsHeaders(origin) });
        }
        let parsed: URL;
        try {
            parsed = new URL(target);
        } catch {
            return NextResponse.json({ error: "Invalid url" }, { status: 400, headers: corsHeaders(origin) });
        }
        const host = parsed.hostname.toLowerCase();
        const allowed = host === "xhslink.com"
            || host.endsWith(".xhslink.com")
            || host === "xhslink.cn"
            || host.endsWith(".xhslink.cn")
            || host === "xiaohongshu.com"
            || host.endsWith(".xiaohongshu.com")
            || host === "rednote.com"
            || host.endsWith(".rednote.com");
        if (!allowed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
            return NextResponse.json({ error: "Host not allowed" }, { status: 403, headers: corsHeaders(origin) });
        }
        try {
            let currentUrl = parsed.toString();
            for (let hop = 0; hop < 6; hop += 1) {
                const resp = await fetch(currentUrl, {
                    method: "GET",
                    redirect: "manual",
                    headers: {
                        "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
                        "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                    },
                });
                const location = resp.headers.get("location");
                if (!location) {
                    // 某些短链会在响应 HTML 的 meta/script 中跳转
                    const bodyUrl = resp.url && resp.url !== currentUrl ? resp.url : currentUrl;
                    return NextResponse.json({ ok: true, resolvedUrl: bodyUrl }, { status: 200, headers: corsHeaders(origin) });
                }
                const nextUrl = new URL(location, currentUrl).toString();
                currentUrl = nextUrl;
                if (/\/(?:explore|discovery\/item|item)\/[0-9a-fA-F]{16,}/.test(nextUrl)) {
                    return NextResponse.json({ ok: true, resolvedUrl: nextUrl }, { status: 200, headers: corsHeaders(origin) });
                }
            }
            return NextResponse.json({ ok: true, resolvedUrl: currentUrl }, { status: 200, headers: corsHeaders(origin) });
        } catch (err) {
            return NextResponse.json(
                { ok: false, error: err instanceof Error ? err.message : String(err) },
                { status: 502, headers: corsHeaders(origin) },
            );
        }
    }
    if (cleanCommand === "image") {
        const target = req.nextUrl.searchParams.get("url")?.trim() || "";
        if (!target) {
            return NextResponse.json({ error: "Missing url" }, { status: 400, headers: corsHeaders(origin) });
        }
        let parsed: URL;
        try {
            parsed = new URL(target);
        } catch {
            return NextResponse.json({ error: "Invalid url" }, { status: 400, headers: corsHeaders(origin) });
        }
        const host = parsed.hostname.toLowerCase();
        const allowed = host.endsWith(".xhscdn.com")
            || host === "xhscdn.com"
            || host.endsWith(".xiaohongshu.com")
            || host.endsWith(".rednote.com");
        if (!allowed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
            return NextResponse.json({ error: "Host not allowed" }, { status: 403, headers: corsHeaders(origin) });
        }
        try {
            const upstream = await fetch(parsed.toString(), {
                headers: {
                    referer: host.endsWith(".rednote.com") ? "https://www.rednote.com/" : "https://www.xiaohongshu.com/",
                    "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36",
                },
            });
            if (!upstream.ok) {
                return NextResponse.json({ error: `HTTP ${upstream.status}` }, { status: upstream.status, headers: corsHeaders(origin) });
            }
            const contentType = upstream.headers.get("content-type") || "image/jpeg";
            const bytes = await upstream.arrayBuffer();
            return new NextResponse(bytes, {
                status: 200,
                headers: {
                    ...corsHeaders(origin),
                    "Content-Type": contentType,
                    "Cache-Control": "public, max-age=3600",
                },
            });
        } catch (err) {
            return NextResponse.json(
                { error: err instanceof Error ? err.message : String(err) },
                { status: 502, headers: corsHeaders(origin) },
            );
        }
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
