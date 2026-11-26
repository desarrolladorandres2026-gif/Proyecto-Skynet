import { useSyncExternalStore } from 'react'
import { Toaster } from 'sonner'
import { useEsMovil } from '../layout/useEsMovil.js'

// El tema lo cambia useTema (AppLayout.jsx) poniendo la clase "dark" en <html>;
// se observa esa clase porque este componente vive fuera de ambos shells.
function suscribirTema(alCambiar) {
  const observador = new MutationObserver(alCambiar)
  observador.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
  return () => observador.disconnect()
}
const leerTema = () => (document.documentElement.classList.contains('dark') ? 'dark' : 'light')

// Único contenedor de toasts de la app. Va en la raíz (App.jsx) y no dentro de
// un shell: cuando vivía en AppLayout, en el celular (MobileShell) y en el
// login ningún toast.*() se veía, incluido el aviso de versión nueva.
export default function AvisosEmergentes() {
  const tema = useSyncExternalStore(suscribirTema, leerTema)
  const esMovil = useEsMovil()
  return (
    <Toaster
      theme={tema}
      // En el celular arriba: abajo taparía la barra de navegación.
      position={esMovil ? 'top-center' : 'bottom-right'}
      mobileOffset={{ top: 'calc(env(safe-area-inset-top, 0px) + 12px)' }}
    />
  )
}
