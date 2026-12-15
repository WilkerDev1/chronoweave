// Error types shared by the remote and local transports.
export class ApiError extends Error {
  status: number
  code?: string
  field?: string
  constructor(status: number, message: string, code?: string, field?: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.field = field
  }
}

/** The request never reached the server (offline, DNS, CORS, server down). */
export class NetworkError extends Error {
  constructor(message = 'Sin conexión con el servidor') {
    super(message)
    this.name = 'NetworkError'
  }
}

export const isNetworkError = (e: unknown): e is NetworkError => e instanceof NetworkError
export const isApiError = (e: unknown): e is ApiError => e instanceof ApiError

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 401) return 'La sesión caducó. Inicia sesión de nuevo.'
    if (e.status === 413) return 'El archivo supera el límite permitido (25 MiB).'
    return e.field ? `${e.message} (${e.field})` : e.message
  }
  if (e instanceof NetworkError) return e.message
  if (e instanceof Error) return e.message
  return 'Error inesperado'
}

