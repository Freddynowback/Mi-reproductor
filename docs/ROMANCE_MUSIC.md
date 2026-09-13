# Música compartida — arquitectura técnica

Esta app sigue siendo un reproductor local. El área **Entre nosotros** es una
capacidad adicional: nunca bloquea la biblioteca, la reproducción o la cola
cuando no existe conexión.

## Dos APK, una base de código

Android define un único `flavorDimension` llamado `identity`:

| Variante | Paquete Android | Identidad local |
| --- | --- | --- |
| `freddy` | `com.miproyecto.freddy` | Freddy |
| `pareja` | `com.miproyecto.pareja` | Pareja |

`BuildConfig.ROMANCE_IDENTITY` se expone a JS mediante `BuildIdentityModule`.
Solamente sirve para presentación y registro del dispositivo. La identidad que
autoriza la base de datos siempre es el usuario de **Supabase Auth**; no hay IDs
de usuarios ni secretos repartidos por los componentes de React.

Compila cada APK desde `android/`:

```bash
JAVA_HOME=/ruta/a/jdk-21 bash ./gradlew :app:assembleFreddyDebug
JAVA_HOME=/ruta/a/jdk-21 bash ./gradlew :app:assembleParejaDebug
```

Antes de publicar, configura una llave de firma de release propia. El proyecto
original usaba la llave debug también para `release`; no distribuyas una versión
de producción firmada con ella.

## Supabase

El proyecto configurado es `FRESITA` (`jrlktsojqxjtnlsbrtjf`). La migración
reproducible está en:

`supabase/migrations/202609120001_romance_music.sql` y
las migraciones `202609120002` a `202609120004` del mismo directorio.

No modifica las tablas heredadas de otras aplicaciones. Crea estas tablas nuevas:

- `music_profiles`: un perfil por `auth.users`, nombre y vínculo de pareja.
- `music_devices`: todos los tokens FCM activos de cada usuario.
- `music_tracks`: metadata, SHA-256 y rutas privadas del audio/portada.
- `music_recommendations`: recomendación, nota, clave idempotente y transición `sent → received → opened → added`.
- `music_thinking_events`: eventos auditables de “Pensando en ti”.

Las funciones `create_music_recommendation`, `create_music_thinking_event` y
`register_music_device` derivan el usuario desde `auth.uid()`. El cliente no
elige un destinatario arbitrario: la pareja siempre se obtiene del perfil
vinculado. La función de thinking aplica además un cooldown de 90 segundos por
remitente y canción.

### RLS y Storage

Todas las tablas nuevas tienen RLS activado. Una persona sólo puede leer filas
donde participa; únicamente el destinatario puede avanzar el estado de una
recomendación. Las pistas se suben al bucket **privado** `music-shares` bajo
`users/<auth-user-id>/<sha256>.*`.

Los helpers que evalúan RLS y Storage viven en el esquema no expuesto
`music_private`; no son endpoints RPC públicos. Sólo las tres operaciones que
necesita el cliente autenticado (recomendar, registrar un momento y registrar
un token) permanecen como RPC `SECURITY DEFINER`, cada una validando `auth.uid()`.

Las policies de `storage.objects` permiten subir sólo en la carpeta del propio
usuario y descargar únicamente pistas donde el usuario es el cargador o su
pareja vinculada. Además, la fila de la pista debe apuntar a la carpeta de su
cargador: no puede usarse una fila fabricada para leer otro objeto. La app pide
URLs firmadas de corta vida (5 minutos para audio, 1 hora para portada); nunca
crea URLs públicas.

### Vinculación inicial obligatoria

Cada persona debe crear/iniciar sesión con su propia cuenta en el área **Entre
nosotros**. Después, un administrador del proyecto debe vincular *una sola vez*
los dos UUID de Auth. Esto no se automatiza desde el APK porque cualquier
identificador incluido en él podría extraerse y permitir suplantación.

Ejecuta en el SQL Editor con los UUID reales de las dos cuentas:

```sql
begin;
update public.music_profiles set partner_id = '<UUID_PAREJA>' where id = '<UUID_FREDDY>';
update public.music_profiles set partner_id = '<UUID_FREDDY>' where id = '<UUID_PAREJA>';
commit;
```

La restricción `unique(partner_id)` y la FK diferible garantizan una relación
uno-a-uno. No uses ni copies el patrón legado de IDs `oscar`/`ella` enviados por
el cliente.

## Recomendaciones

1. La persona elige una canción y escribe una nota opcional.
2. El módulo nativo abre el `content://` de MediaStore (o archivo elegido), lo
   copia a almacenamiento privado temporal/persistente y calcula SHA-256.
3. Si la pista no existe para la pareja, se sube al bucket privado y se registra
   en `music_tracks`; la portada se sube sólo si Android la pudo leer.
4. `create_music_recommendation` crea la fila y fija el destinatario desde el
   perfil vinculado. Lleva una clave idempotente persistida: un timeout después
   de crearla no genera una segunda recomendación al reintentar.
5. La app invoca `notify-romance`; aun si FCM falla, la recomendación persistida
   se sincroniza después mediante consulta/Realtime.
6. El destinatario puede previsualizar usando una URL firmada o pulsar **Añadir
   a mi música**. El archivo se descarga y el módulo nativo lo inserta en
   `MediaStore/Music/Nuestras Canciones`, por lo que la biblioteca existente lo
   detecta y queda disponible sin conexión.

Las canciones descargadas recuerdan su checksum en `AsyncStorage`; así se evita
descargar dos veces la misma recomendación. Para canciones locales que no tienen
checksum, se preserva además el comportamiento anterior de MediaStore.

## Offline y realtime

- Reproducción, cola y biblioteca local no hacen llamadas de red.
- Si falla una recomendación después de preparar el archivo, se guarda una
  operación en `AsyncStorage` y el archivo permanece en el directorio privado
  `romance-outbox`.
- Se reintenta al abrir la app, al volverla al frente y al abrir el área
  romántica. Las operaciones pendientes conservan una clave idempotente. Si
  FCM no acepta una entrega, su intento queda auditado en la recomendación o
  evento y se reintenta con un mínimo de 60 segundos; la notificación tiene una
  clave de colapso para no apilar alertas iguales. Un evento de “Pensando en ti”
  no se crea tarde: representa el inicio real de reproducción.
- `music_recommendations` y `music_thinking_events` están publicados para
  Supabase Realtime. Realtime actualiza una app abierta; FCM sólo despierta o
  avisa a una app en segundo plano/cerrada.

## Firebase Cloud Messaging

Las dos apps Android se registraron en el proyecto Firebase `teextrano-bcc3b` y
`android/app/google-services.json` contiene exclusivamente la configuración
pública de cliente. La app obtiene `getToken()`, llama a
`register_music_device`, escucha `onTokenRefresh` y registra varios tokens por
usuario.

`supabase/functions/notify-romance/index.ts` se despliega con `verify_jwt=true`.
Valida el JWT del solicitante, verifica que éste sea el remitente del evento
persistido y consulta los tokens del destinatario con la service role disponible
solamente en Edge Functions. Luego usa FCM HTTP v1. Tokens `UNREGISTERED` o
`INVALID_ARGUMENT` se invalidan en `music_devices`. Una aceptación de FCM se
marca server-side en `notification_sent_at`; los fallos transitorios permanecen
pendientes para reintento. Así el cliente no declara por sí mismo que una
notificación fue entregada.

La función necesita estos secretos ya presentes en el backend (nunca en el
APK): `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY` y `FIREBASE_PROJECT_ID`.
Si no están configurados en el proyecto, son el único requisito de backend que
un administrador debe añadir antes de que FCM pueda entregar mensajes.

En Android el canal `romance` se crea al iniciar la aplicación. El payload sólo
contiene `type`, `recommendation_id`/`thinking_event_id` y `track_id`; al tocar
la notificación se navega al área romántica y los detalles se vuelven a leer de
Supabase.

Para iOS aún se requieren dos targets/schemes con bundle IDs distintos, sus
`GoogleService-Info.plist` y credenciales APNs en Firebase. Es una intervención
manual necesaria porque requiere acceso a Apple Developer y certificados que no
deben existir en el repositorio.

## Operación y seguridad

- La clave `sb_publishable_…` en `src/romance/supabase.ts` es una clave pública
  de cliente y se protege con RLS. No añadas una `service_role` ni una cuenta de
  servicio Firebase al repositorio.
- `.env*` y `*.keystore` están ignorados. `google-services.json` puede
  versionarse: contiene identificadores públicos de cliente, no una cuenta
  administrativa.
- La auditoría de las apps de referencia detectó topics FCM sin registro/rotación
  de tokens y tablas antiguas sin RLS. Esas tablas se dejan intactas para no
  romper sus apps, pero no deben usarse para esta funcionalidad.
