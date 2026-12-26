export function encodePort(port: string): string
export function nyatermHeaders(token: string | null, extra?: Record<string, string>): Record<string, string>
export function requestText(baseUrl: string, token: string | null, method: string, path: string, init?: { body?: string, headers?: Record<string, string>, signal?: AbortSignal }): Promise<{ status: number, body: string }>
