import { useEffect, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { AppUpdate, AppUpdateAvailability, FlexibleUpdateInstallStatus } from "@capawesome/capacitor-app-update";

const APPLE_APP_ID = "6836100621";

function versaoMaisNova(atual, disponivel) {
  const a = (atual || "0").split(".").map(Number);
  const d = (disponivel || "0").split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, d.length); i++) {
    const x = d[i] || 0;
    const y = a[i] || 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return false;
}

/**
 * Avisa quando tem uma versão nova do app — nunca bloqueia nem força nada,
 * só mostra um aviso que a pessoa pode ignorar. No Android usa a atualização
 * "flexível" de verdade (baixa em segundo plano, aplica quando a pessoa
 * tocar); no iPhone só abre a App Store, já que a Apple não tem esse recurso.
 */
export function useAppUpdate() {
  const [disponivel, setDisponivel] = useState(false);
  const [baixado, setBaixado] = useState(false);
  const [atualizando, setAtualizando] = useState(false);
  const plataforma = useRef(Capacitor.getPlatform());

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let cancelado = false;

    AppUpdate.getAppUpdateInfo()
      .then((info) => {
        if (cancelado) return;
        if (plataforma.current === "android") {
          setDisponivel(info.updateAvailability === AppUpdateAvailability.UPDATE_AVAILABLE && !!info.flexibleUpdateAllowed);
        } else {
          setDisponivel(versaoMaisNova(info.currentVersionName, info.availableVersionName));
        }
      })
      .catch(() => {});

    return () => { cancelado = true; };
  }, []);

  useEffect(() => {
    if (plataforma.current !== "android") return undefined;
    let handle;
    AppUpdate.addListener("onFlexibleUpdateStateChange", (estado) => {
      if (estado.installStatus === FlexibleUpdateInstallStatus.DOWNLOADED) setBaixado(true);
    }).then((h) => { handle = h; });
    return () => { handle?.remove(); };
  }, []);

  const atualizar = async () => {
    if (plataforma.current !== "android") {
      await AppUpdate.openAppStore({ appId: APPLE_APP_ID }).catch(() => {});
      return;
    }
    if (baixado) {
      await AppUpdate.completeFlexibleUpdate().catch(() => {});
      return;
    }
    setAtualizando(true);
    try {
      await AppUpdate.startFlexibleUpdate();
    } catch {
      // pessoa cancelou o diálogo do sistema — sem problema, tenta de novo depois
    } finally {
      setAtualizando(false);
    }
  };

  return { disponivel, baixado, atualizando, atualizar };
}
