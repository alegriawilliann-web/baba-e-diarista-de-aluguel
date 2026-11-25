import { Elysia } from "elysia";
import { AppError } from "../errors";

const MENSAGENS_CAMPO: Record<string, string> = {
  email: "Digite um e-mail válido, sem espaços.",
  password: "A senha precisa ter pelo menos 8 caracteres.",
  newPassword: "A senha precisa ter pelo menos 8 caracteres.",
  name: "Digite seu nome completo.",
  code: "O código precisa ter 6 números.",
};

/** Traduz o erro de validação do Elysia (um JSON técnico) numa frase que o
 * app pode mostrar direto pra pessoa. */
function mensagemValidacao(error: any): string {
  const caminho: string = error?.valueError?.path ?? error?.all?.[0]?.path ?? "";
  const campo = caminho.split("/").filter(Boolean)[0] ?? "";
  return MENSAGENS_CAMPO[campo] ?? "Confira os dados preenchidos e tente de novo.";
}

/** Maps known AppError subclasses to consistent JSON responses; anything
 * unexpected logs server-side and returns a bare 500 without leaking
 * internals to the client. */
export const errorMiddleware = new Elysia({ name: "error-middleware" }).onError({ as: "global" }, ({ error, set, code }) => {
  if (error instanceof AppError) {
    set.status = error.status;
    return { error: { code: error.code, message: error.message } };
  }

  if (code === "VALIDATION") {
    set.status = 422;
    return { error: { code: "VALIDATION_ERROR", message: mensagemValidacao(error) } };
  }

  if (code === "NOT_FOUND") {
    set.status = 404;
    return { error: { code: "NOT_FOUND", message: "Rota não encontrada" } };
  }

  console.error("[unhandled error]", error);
  set.status = 500;
  return { error: { code: "INTERNAL_ERROR", message: "Erro interno do servidor" } };
});
