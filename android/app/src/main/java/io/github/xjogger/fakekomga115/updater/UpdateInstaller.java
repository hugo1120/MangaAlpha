package io.github.xjogger.fakekomga115.updater;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.ClipData;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.content.FileProvider;

import io.github.xjogger.fakekomga115.InstallStatusReceiver;
import io.github.xjogger.fakekomga115.shell.DiagnosticsLog;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

public final class UpdateInstaller {
    public static final String APK_MIME_TYPE = "application/vnd.android.package-archive";
    public static final String UPDATES_DIR_NAME = "updates";
    public static final long DEFAULT_STALE_APK_MAX_AGE_MS = 6L * 60L * 60L * 1000L;

    public enum RouteAction {
        /** Branch 0: No third-party installer found; use PackageInstaller.Session. */
        SYSTEM_SESSION,
        /** Branch A: System default handler is a third-party installer; launch explicitly with 0 extra clicks. */
        DIRECT_THIRD_PARTY,
        /** Branch B: Third-party installer(s) installed, but not system default; show in-app chooser dialog. */
        CHOOSE_INSTALLER
    }

    public static final class InstallerCandidate {
        public final ComponentName component;
        public final String packageName;
        public final String label;

        public InstallerCandidate(ComponentName component, String label) {
            this.component = component;
            this.packageName = component.getPackageName();
            this.label = label;
        }
    }

    public static final class RoutePlan {
        public final RouteAction action;
        public final Intent viewIntent;
        public final Uri contentUri;
        public final InstallerCandidate defaultThirdParty;
        public final List<InstallerCandidate> thirdPartyCandidates;

        RoutePlan(
                RouteAction action,
                Intent viewIntent,
                Uri contentUri,
                InstallerCandidate defaultThirdParty,
                List<InstallerCandidate> thirdPartyCandidates
        ) {
            this.action = action;
            this.viewIntent = viewIntent;
            this.contentUri = contentUri;
            this.defaultThirdParty = defaultThirdParty;
            this.thirdPartyCandidates = Collections.unmodifiableList(new ArrayList<>(thirdPartyCandidates));
        }
    }

    private UpdateInstaller() {}

    public static boolean canInstallPackages(Context context) {
        if (context == null) return false;
        if (Build.VERSION.SDK_INT >= 26) {
            try {
                return context.getPackageManager().canRequestPackageInstalls();
            } catch (Throwable ignored) {
                return false;
            }
        }
        return true;
    }

    public static void openInstallPermissionSettings(Activity activity) {
        if (activity == null) return;
        Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + activity.getPackageName()));
        activity.startActivity(intent);
    }

    public static Uri createApkContentUri(Context context, File apkFile) {
        return FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", apkFile);
    }

    public static Intent createViewIntent(Uri contentUri) {
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(contentUri, APK_MIME_TYPE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        intent.setClipData(ClipData.newRawUri(null, contentUri));
        return intent;
    }

    public static Intent buildExplicitInstallerIntent(Intent baseIntent, Uri contentUri, ComponentName component) {
        Intent explicit = baseIntent != null ? new Intent(baseIntent) : new Intent(Intent.ACTION_VIEW);
        explicit.setDataAndType(contentUri, APK_MIME_TYPE);
        explicit.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        explicit.setClipData(ClipData.newRawUri(null, contentUri));
        explicit.setComponent(component);
        return explicit;
    }

    public static boolean hasThirdPartyInstaller(Context context) {
        if (context == null) return false;
        try {
            Uri probeUri = Uri.parse("content://" + context.getPackageName()
                    + ".fileprovider/" + UPDATES_DIR_NAME + "/probe.apk");
            return !queryThirdPartyInstallers(context, createViewIntent(probeUri)).isEmpty();
        } catch (Throwable ignored) {
            return false;
        }
    }

    public static List<InstallerCandidate> queryThirdPartyInstallers(Context context, Intent viewIntent) {
        if (context == null || viewIntent == null) return Collections.emptyList();
        PackageManager pm = context.getPackageManager();
        if (pm == null) return Collections.emptyList();
        List<ResolveInfo> resolved = queryActivities(pm, viewIntent, PackageManager.MATCH_ALL);
        if (resolved == null || resolved.isEmpty()) return Collections.emptyList();

        String selfPkg = context.getPackageName();
        List<InstallerCandidate> thirdParty = new ArrayList<>();
        Set<ComponentName> seen = new LinkedHashSet<>();
        for (ResolveInfo info : resolved) {
            if (info == null || info.activityInfo == null) continue;
            ActivityInfo ai = info.activityInfo;
            String pkg = ai.packageName;
            String cls = ai.name;
            if (pkg == null || pkg.isEmpty() || cls == null || cls.isEmpty()) continue;
            if (pkg.equals(selfPkg) || "android".equals(pkg)) continue;
            ApplicationInfo appInfo = ai.applicationInfo;
            if (appInfo == null) {
                try {
                    appInfo = pm.getApplicationInfo(pkg, 0);
                } catch (Throwable ignored) {
                    appInfo = null;
                }
            }
            if (appInfo != null
                    && (appInfo.flags & (ApplicationInfo.FLAG_SYSTEM | ApplicationInfo.FLAG_UPDATED_SYSTEM_APP)) != 0) {
                continue;
            }
            ComponentName component = new ComponentName(pkg, cls);
            if (!seen.add(component)) continue;
            String label = resolveLabel(pm, info, appInfo, pkg);
            thirdParty.add(new InstallerCandidate(component, label));
        }
        return thirdParty;
    }

    public static RoutePlan resolveRoute(Context context, File apkFile) {
        if (context == null || apkFile == null || !apkFile.isFile() || apkFile.length() <= 0) {
            return new RoutePlan(RouteAction.SYSTEM_SESSION, null, null, null, Collections.emptyList());
        }
        Uri contentUri;
        try {
            contentUri = createApkContentUri(context, apkFile);
        } catch (Throwable t) {
            DiagnosticsLog.append(context, "warn", "android_update", "fileprovider_uri",
                    t.getClass().getSimpleName(), t.getMessage());
            return new RoutePlan(RouteAction.SYSTEM_SESSION, null, null, null, Collections.emptyList());
        }
        Intent viewIntent = createViewIntent(contentUri);
        List<InstallerCandidate> thirdParty = queryThirdPartyInstallers(context, viewIntent);
        if (thirdParty.isEmpty()) {
            return new RoutePlan(RouteAction.SYSTEM_SESSION, viewIntent, contentUri, null, Collections.emptyList());
        }

        PackageManager pm = context.getPackageManager();
        ResolveInfo defaultInfo = pm != null ? resolveDefaultActivity(pm, viewIntent) : null;
        InstallerCandidate defaultMatch = findDefaultMatch(defaultInfo, thirdParty);
        if (defaultMatch != null) {
            return new RoutePlan(RouteAction.DIRECT_THIRD_PARTY, viewIntent, contentUri, defaultMatch, thirdParty);
        }
        return new RoutePlan(RouteAction.CHOOSE_INSTALLER, viewIntent, contentUri, null, thirdParty);
    }

    /**
     * Must be invoked on the UI thread with a foreground Activity so URI permissions remain
     * attached to the foreground task and bypass OEM ROM interception of implicit ACTION_VIEW.
     */
    public static boolean launchExplicitInstaller(
            Activity activity,
            Intent baseIntent,
            Uri contentUri,
            ComponentName component
    ) {
        if (activity == null || activity.isFinishing() || activity.isDestroyed()
                || contentUri == null || component == null) {
            return false;
        }
        Intent explicit = buildExplicitInstallerIntent(baseIntent, contentUri, component);
        try {
            activity.grantUriPermission(component.getPackageName(), contentUri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
            activity.startActivity(explicit);
            return true;
        } catch (Throwable t) {
            DiagnosticsLog.append(activity, "warn", "android_update", "launch_external_installer",
                    t.getClass().getSimpleName(), t.getMessage());
            return false;
        }
    }

    public static String formatCandidateChoiceLabel(InstallerCandidate candidate) {
        String base = candidate != null && candidate.label != null && !candidate.label.isEmpty()
                ? candidate.label
                : (candidate != null ? candidate.packageName : "第三方安装器");
        return base.contains("推荐") ? base : base + "（推荐）";
    }

    public static int cleanupStaleApks(Context context, File activeApk) {
        return cleanupStaleApks(context, activeApk, DEFAULT_STALE_APK_MAX_AGE_MS);
    }

    public static int cleanupStaleApks(Context context, File activeApk, long maxAgeMs) {
        if (context == null) return 0;
        File updatesDir = new File(context.getCacheDir(), UPDATES_DIR_NAME);
        return cleanupStaleApks(updatesDir, activeApk, maxAgeMs, System.currentTimeMillis());
    }

    public static int cleanupStaleApks(File updatesDir, File activeApk, long maxAgeMs, long nowMs) {
        if (updatesDir == null || !updatesDir.isDirectory()) return 0;
        File[] files = updatesDir.listFiles();
        if (files == null || files.length == 0) return 0;
        String activeKey = canonicalOrAbsolutePath(activeApk);
        int deleted = 0;
        for (File file : files) {
            if (file == null || !file.isFile()) continue;
            if (!file.getName().toLowerCase(Locale.ROOT).endsWith(".apk")) continue;
            if (activeKey != null && activeKey.equals(canonicalOrAbsolutePath(file))) continue;
            long ageMs = nowMs - file.lastModified();
            if (maxAgeMs <= 0L || ageMs >= maxAgeMs) {
                if (file.delete()) deleted++;
            }
        }
        return deleted;
    }

    private static String canonicalOrAbsolutePath(File file) {
        if (file == null) return null;
        try {
            return file.getCanonicalPath();
        } catch (IOException ignored) {
            return file.getAbsolutePath();
        }
    }

    private static InstallerCandidate findDefaultMatch(ResolveInfo defaultInfo, List<InstallerCandidate> thirdParty) {
        if (defaultInfo == null || defaultInfo.activityInfo == null) return null;
        String pkg = defaultInfo.activityInfo.packageName;
        String cls = defaultInfo.activityInfo.name;
        if (pkg == null || pkg.isEmpty()) return null;
        if (cls != null && !cls.isEmpty()) {
            ComponentName target = new ComponentName(pkg, cls);
            for (InstallerCandidate candidate : thirdParty) {
                if (target.equals(candidate.component)) return candidate;
            }
        }
        for (InstallerCandidate candidate : thirdParty) {
            if (pkg.equals(candidate.packageName)) return candidate;
        }
        return null;
    }

    private static String resolveLabel(
            PackageManager pm,
            ResolveInfo info,
            ApplicationInfo appInfo,
            String fallbackPkg
    ) {
        try {
            CharSequence loaded = info.loadLabel(pm);
            if (loaded != null) {
                String text = loaded.toString().trim();
                if (!text.isEmpty()) return text;
            }
        } catch (Throwable ignored) {}
        if (appInfo != null) {
            try {
                CharSequence loaded = pm.getApplicationLabel(appInfo);
                if (loaded != null) {
                    String text = loaded.toString().trim();
                    if (!text.isEmpty()) return text;
                }
            } catch (Throwable ignored) {}
        }
        return fallbackPkg;
    }

    @SuppressWarnings("deprecation")
    private static List<ResolveInfo> queryActivities(PackageManager pm, Intent intent, int flags) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                return pm.queryIntentActivities(intent, PackageManager.ResolveInfoFlags.of(flags));
            }
            return pm.queryIntentActivities(intent, flags);
        } catch (Throwable ignored) {
            return Collections.emptyList();
        }
    }

    @SuppressWarnings("deprecation")
    private static ResolveInfo resolveDefaultActivity(PackageManager pm, Intent intent) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                return pm.resolveActivity(intent, PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_DEFAULT_ONLY));
            }
            return pm.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY);
        } catch (Throwable ignored) {
            return null;
        }
    }

    public static void installApk(Context context, File apkFile) throws IOException {
        if (context == null || apkFile == null || !apkFile.isFile() || apkFile.length() <= 0) {
            throw new IOException("APK file is missing or empty");
        }
        PackageInstaller installer = context.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams params =
                new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(context.getPackageName());
        params.setSize(apkFile.length());
        int sessionId = installer.createSession(params);
        PackageInstaller.Session session = null;
        try {
            session = installer.openSession(sessionId);
            try (InputStream in = new FileInputStream(apkFile);
                 OutputStream out = session.openWrite("mangaalpha-update.apk", 0, apkFile.length())) {
                byte[] buf = new byte[64 * 1024];
                int read;
                while ((read = in.read(buf)) != -1) {
                    out.write(buf, 0, read);
                }
                session.fsync(out);
            }
            Intent callbackIntent = new Intent(context, InstallStatusReceiver.class);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 31) {
                // Explicit non-exported BroadcastReceiver target; FLAG_MUTABLE is required so Android
                // populates EXTRA_STATUS and EXTRA_INTENT for PackageInstaller.Session.commit().
                flags |= PendingIntent.FLAG_MUTABLE;
            }
            PendingIntent pending = PendingIntent.getBroadcast(context, sessionId, callbackIntent, flags);
            session.commit(pending.getIntentSender());
        } catch (IOException | RuntimeException e) {
            if (session != null) {
                try { session.abandon(); } catch (Throwable ignored) {}
            }
            throw e;
        } finally {
            if (session != null) {
                try { session.close(); } catch (Throwable ignored) {}
            }
        }
    }
}
