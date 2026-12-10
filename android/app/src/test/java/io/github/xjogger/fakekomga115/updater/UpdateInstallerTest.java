package io.github.xjogger.fakekomga115.updater;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ActivityInfo;
import android.content.pm.ApplicationInfo;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Looper;
import android.view.View;
import android.widget.ListView;
import android.widget.TextView;

import androidx.core.content.FileProvider;

import io.github.xjogger.fakekomga115.SettingsActivity;
import io.github.xjogger.fakekomga115.shell.AppBootstrapPrefs;

import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.android.controller.ActivityController;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowAlertDialog;
import org.robolectric.shadows.ShadowPackageManager;

import java.io.File;
import java.io.FileOutputStream;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.util.Map;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.robolectric.Shadows.shadowOf;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = {34})
public class UpdateInstallerTest {
    private Context app;
    private File updatesDir;
    private File sampleApk;

    @Before
    public void setUp() throws Exception {
        app = RuntimeEnvironment.getApplication();
        resetFileProviderCache();
        updatesDir = new File(app.getCacheDir(), UpdateInstaller.UPDATES_DIR_NAME);
        deleteRecursively(updatesDir);
        assertTrue(updatesDir.mkdirs() || updatesDir.isDirectory());
        sampleApk = writeApk(new File(updatesDir, "mangaalpha-update-test.apk"), "dummy-apk-payload");
    }

    @Test
    public void branch0RoutesToSystemSessionWhenOnlySystemOrSelfInstallersExist() {
        registerInstaller("com.android.packageinstaller", "com.android.packageinstaller.InstallStart",
                "系统安装器", ApplicationInfo.FLAG_SYSTEM, 100);
        registerInstaller("com.miui.packageinstaller", "com.miui.packageinstaller.InstallActivity",
                "应用包管理组件", ApplicationInfo.FLAG_UPDATED_SYSTEM_APP, 50);
        registerInstaller(app.getPackageName(), app.getPackageName() + ".DummyInstaller",
                "Self", 0, 10);

        assertFalse(UpdateInstaller.hasThirdPartyInstaller(app));
        UpdateInstaller.RoutePlan plan = UpdateInstaller.resolveRoute(app, sampleApk);
        assertEquals(UpdateInstaller.RouteAction.SYSTEM_SESSION, plan.action);
        assertTrue(plan.thirdPartyCandidates.isEmpty());
        assertNull(plan.defaultThirdParty);
        assertNotNull(plan.contentUri);
        assertEquals("content", plan.contentUri.getScheme());
        assertEquals(app.getPackageName() + ".fileprovider", plan.contentUri.getAuthority());

        assertViewIntentHasClipDataAndReadGrant(plan.viewIntent, plan.contentUri);
    }

    @Test
    public void branchARoutesDirectlyWhenThirdPartyInstallerIsSystemDefault() {
        ComponentName installerX = new ComponentName(
                "com.rosan.installer.x", "com.rosan.installer.x.InstallActivity");
        registerInstaller(installerX.getPackageName(), installerX.getClassName(), "InstallerX", 0, 200);
        registerInstaller("com.android.packageinstaller", "com.android.packageinstaller.InstallStart",
                "系统安装器", ApplicationInfo.FLAG_SYSTEM, 50);
        setSystemDefaultResolver(installerX, "InstallerX", 0);

        assertTrue(UpdateInstaller.hasThirdPartyInstaller(app));
        UpdateInstaller.RoutePlan plan = UpdateInstaller.resolveRoute(app, sampleApk);
        assertEquals(UpdateInstaller.RouteAction.DIRECT_THIRD_PARTY, plan.action);
        assertNotNull(plan.defaultThirdParty);
        assertEquals(installerX, plan.defaultThirdParty.component);
        assertEquals("InstallerX", plan.defaultThirdParty.label);
        assertEquals(1, plan.thirdPartyCandidates.size());

        try (ActivityController<Activity> controller = Robolectric.buildActivity(Activity.class).setup()) {
            Activity activity = controller.get();
            assertTrue(UpdateInstaller.launchExplicitInstaller(
                    activity, plan.viewIntent, plan.contentUri, plan.defaultThirdParty.component));
            Intent started = shadowOf(activity).getNextStartedActivity();
            assertNotNull(started);
            assertEquals(installerX, started.getComponent());
            assertViewIntentHasClipDataAndReadGrant(started, plan.contentUri);
            assertTrue("APK file must remain intact for async external installer read", sampleApk.isFile());
        }
    }

    @Test
    public void settingsActivityBranchALaunchesThirdPartyDirectlyWithZeroExtraClicks() throws Exception {
        ComponentName installerX = new ComponentName(
                "com.rosan.installer.x", "com.rosan.installer.x.InstallActivity");
        registerInstaller(installerX.getPackageName(), installerX.getClassName(), "InstallerX", 0, 200);
        registerInstaller("com.android.packageinstaller", "com.android.packageinstaller.InstallStart",
                "系统安装器", ApplicationInfo.FLAG_SYSTEM, 50);
        setSystemDefaultResolver(installerX, "InstallerX", 0);

        AppBootstrapPrefs prefs = new AppBootstrapPrefs(app);
        prefs.useRemote("https://manga.example.com");

        try (ActivityController<SettingsActivity> controller = Robolectric.buildActivity(SettingsActivity.class).setup()) {
            SettingsActivity activity = controller.get();
            shadowOf(Looper.getMainLooper()).idle();

            // Verify e-ink hardware probe section is hidden in non-eink mode.
            Field probeCardField = SettingsActivity.class.getDeclaredField("einkProbeCard");
            probeCardField.setAccessible(true);
            View probeCard = (View) probeCardField.get(activity);
            assertNotNull(probeCard);
            assertEquals(View.GONE, probeCard.getVisibility());

            Method launchMethod = SettingsActivity.class.getDeclaredMethod("launchApkInstaller", File.class);
            launchMethod.setAccessible(true);
            launchMethod.invoke(activity, sampleApk);
            shadowOf(Looper.getMainLooper()).idle();

            assertNull("Branch A must NOT show chooser dialog", ShadowAlertDialog.getLatestAlertDialog());
            Intent started = shadowOf(activity).getNextStartedActivity();
            assertNotNull(started);
            assertEquals(installerX, started.getComponent());
            assertViewIntentHasClipDataAndReadGrant(started, UpdateInstaller.createApkContentUri(app, sampleApk));
            assertTrue("APK file must remain intact for external installer", sampleApk.isFile());
        }
    }

    @Test
    public void branchBReturnsCandidatesForInAppChooserWhenDefaultIsSystemOrResolver() {
        ComponentName oemInstaller = new ComponentName(
                "com.miui.packageinstaller", "com.miui.packageinstaller.InstallActivity");
        ComponentName installerX = new ComponentName(
                "com.rosan.installer.x", "com.rosan.installer.x.InstallActivity");
        ComponentName shizukuInstaller = new ComponentName(
                "moe.shizuku.installer", "moe.shizuku.installer.MainActivity");

        // OEM system installer is the system default -> must trigger Branch B chooser (3A).
        registerInstaller(oemInstaller.getPackageName(), oemInstaller.getClassName(),
                "OEM 安装器", ApplicationInfo.FLAG_SYSTEM, 300);
        registerInstaller(installerX.getPackageName(), installerX.getClassName(), "InstallerX", 0, 100);
        registerInstaller(shizukuInstaller.getPackageName(), shizukuInstaller.getClassName(), "Shizuku 安装器", 0, 50);
        setSystemDefaultResolver(oemInstaller, "OEM 安装器", ApplicationInfo.FLAG_SYSTEM);

        UpdateInstaller.RoutePlan plan = UpdateInstaller.resolveRoute(app, sampleApk);
        assertEquals(UpdateInstaller.RouteAction.CHOOSE_INSTALLER, plan.action);
        assertNull(plan.defaultThirdParty);
        assertEquals(2, plan.thirdPartyCandidates.size());
        boolean sawInstallerX = false;
        boolean sawShizuku = false;
        for (UpdateInstaller.InstallerCandidate candidate : plan.thirdPartyCandidates) {
            if (installerX.equals(candidate.component)) {
                sawInstallerX = true;
                assertEquals("InstallerX（推荐）", UpdateInstaller.formatCandidateChoiceLabel(candidate));
            } else if (shizukuInstaller.equals(candidate.component)) {
                sawShizuku = true;
            }
        }
        assertTrue(sawInstallerX);
        assertTrue(sawShizuku);

        try (ActivityController<Activity> controller = Robolectric.buildActivity(Activity.class).setup()) {
            Activity activity = controller.get();
            assertTrue(UpdateInstaller.launchExplicitInstaller(
                    activity, plan.viewIntent, plan.contentUri, installerX));
            Intent started = shadowOf(activity).getNextStartedActivity();
            assertNotNull(started);
            assertEquals(installerX, started.getComponent());
            assertViewIntentHasClipDataAndReadGrant(started, plan.contentUri);
        }
    }

    @Test
    public void settingsActivityBranchBShowsInAppChooserAndPreservesApkFile() throws Exception {
        ComponentName oemInstaller = new ComponentName(
                "com.miui.packageinstaller", "com.miui.packageinstaller.InstallActivity");
        ComponentName installerX = new ComponentName(
                "com.rosan.installer.x", "com.rosan.installer.x.InstallActivity");
        registerInstaller(oemInstaller.getPackageName(), oemInstaller.getClassName(),
                "OEM 安装器", ApplicationInfo.FLAG_SYSTEM, 300);
        registerInstaller(installerX.getPackageName(), installerX.getClassName(), "InstallerX", 0, 100);
        setSystemDefaultResolver(oemInstaller, "OEM 安装器", ApplicationInfo.FLAG_SYSTEM);

        AppBootstrapPrefs prefs = new AppBootstrapPrefs(app);
        prefs.useEinkRemote("https://manga.example.com");

        try (ActivityController<SettingsActivity> controller = Robolectric.buildActivity(SettingsActivity.class).setup()) {
            SettingsActivity activity = controller.get();
            shadowOf(Looper.getMainLooper()).idle();

            // Verify e-ink hardware probe section is visible in e-ink mode.
            Field probeCardField = SettingsActivity.class.getDeclaredField("einkProbeCard");
            probeCardField.setAccessible(true);
            View probeCard = (View) probeCardField.get(activity);
            assertNotNull(probeCard);
            assertEquals(View.VISIBLE, probeCard.getVisibility());

            Method launchMethod = SettingsActivity.class.getDeclaredMethod("launchApkInstaller", File.class);
            launchMethod.setAccessible(true);
            launchMethod.invoke(activity, sampleApk);
            shadowOf(Looper.getMainLooper()).idle();

            AlertDialog dialog = ShadowAlertDialog.getLatestAlertDialog();
            assertNotNull("Branch B must display in-app AlertDialog chooser", dialog);
            assertTrue(dialog.isShowing());
            ListView listView = dialog.getListView();
            assertNotNull(listView);
            assertEquals(2, listView.getCount());
            assertEquals("InstallerX（推荐）", listView.getAdapter().getItem(0).toString());
            assertEquals("系统默认安装器", listView.getAdapter().getItem(1).toString());

            // Select InstallerX from the in-app dialog.
            shadowOf(dialog).clickOnItem(0);
            shadowOf(Looper.getMainLooper()).idle();

            Intent started = shadowOf(activity).getNextStartedActivity();
            assertNotNull(started);
            assertEquals(installerX, started.getComponent());
            assertViewIntentHasClipDataAndReadGrant(started, UpdateInstaller.createApkContentUri(app, sampleApk));
            assertTrue("APK file must NOT be deleted immediately after invoking external installer", sampleApk.isFile());

            Field progressTextField = SettingsActivity.class.getDeclaredField("updateProgressText");
            progressTextField.setAccessible(true);
            TextView progressText = (TextView) progressTextField.get(activity);
            assertEquals("正在调用安装器…", progressText.getText().toString());
        }
    }

    @Test
    public void launchExplicitInstallerReturnsFalseForSilentFallbackWhenStartActivityThrows() {
        ComponentName broken = new ComponentName("com.broken.installer", "com.broken.installer.InstallActivity");
        Uri uri = UpdateInstaller.createApkContentUri(app, sampleApk);
        Intent baseIntent = UpdateInstaller.createViewIntent(uri);

        try (ActivityController<ThrowingActivity> controller = Robolectric.buildActivity(ThrowingActivity.class).setup()) {
            ThrowingActivity activity = controller.get();
            activity.throwOnStart = new ActivityNotFoundException("simulated missing activity");
            assertFalse(UpdateInstaller.launchExplicitInstaller(activity, baseIntent, uri, broken));

            activity.throwOnStart = new SecurityException("simulated ROM security restriction");
            assertFalse(UpdateInstaller.launchExplicitInstaller(activity, baseIntent, uri, broken));
            assertTrue("APK file must survive failed external launch for PackageInstaller fallback", sampleApk.isFile());
        }
    }

    @Test
    public void cleanupStaleApksRemovesExpiredFilesWithoutDeletingActiveApkOrFreshDownloads() throws Exception {
        long now = 1_700_000_000_000L;
        long maxAge = 6L * 60L * 60L * 1000L;

        File staleOld = writeApk(new File(updatesDir, "old-release.apk"), "old");
        File staleActive = writeApk(new File(updatesDir, "active-release.apk"), "active");
        File freshOther = writeApk(new File(updatesDir, "fresh-release.apk"), "fresh");
        File nonApkNote = writeApk(new File(updatesDir, "keep.txt"), "note");

        assertTrue(staleOld.setLastModified(now - maxAge - 10_000L));
        assertTrue(staleActive.setLastModified(now - maxAge - 20_000L));
        assertTrue(freshOther.setLastModified(now - 60_000L));
        assertTrue(nonApkNote.setLastModified(now - maxAge - 30_000L));
        assertTrue(sampleApk.setLastModified(now - 30_000L));

        int removedOnStartup = UpdateInstaller.cleanupStaleApks(updatesDir, staleActive, maxAge, now);
        assertEquals(1, removedOnStartup);
        assertFalse("Expired inactive APK should be deleted", staleOld.exists());
        assertTrue("Active APK must NEVER be deleted even if older than maxAge", staleActive.exists());
        assertTrue("Fresh APK should remain while within maxAge", freshOther.exists());
        assertTrue("Non-APK files must not be deleted", nonApkNote.exists());

        // Pre-download sweep (maxAge = 0) clears all non-active APKs while still protecting activeApk.
        int removedBeforeDownload = UpdateInstaller.cleanupStaleApks(updatesDir, staleActive, 0L, now);
        assertEquals(2, removedBeforeDownload);
        assertTrue("Active APK must still survive maxAge=0 sweep", staleActive.exists());
        assertFalse(freshOther.exists());
        assertFalse(sampleApk.exists());
        assertTrue(nonApkNote.exists());
    }

    private void assertViewIntentHasClipDataAndReadGrant(Intent intent, Uri expectedUri) {
        assertNotNull(intent);
        assertEquals(Intent.ACTION_VIEW, intent.getAction());
        assertEquals(UpdateInstaller.APK_MIME_TYPE, intent.getType());
        assertEquals(expectedUri, intent.getData());
        assertTrue("Intent must carry FLAG_GRANT_READ_URI_PERMISSION",
                (intent.getFlags() & Intent.FLAG_GRANT_READ_URI_PERMISSION) != 0);
        ClipData clip = intent.getClipData();
        assertNotNull("Intent must carry ClipData for URI permission propagation", clip);
        assertTrue(clip.getItemCount() >= 1);
        assertEquals(expectedUri, clip.getItemAt(0).getUri());
    }

    private void registerInstaller(String pkg, String className, String label, int appFlags, int priority) {
        ShadowPackageManager shadowPm = shadowOf(app.getPackageManager());
        ComponentName cn = new ComponentName(pkg, className);
        ActivityInfo ai = shadowPm.addActivityIfNotPresent(cn);
        ai.exported = true;
        ai.nonLocalizedLabel = label;
        if (ai.applicationInfo == null) {
            ai.applicationInfo = new ApplicationInfo();
            ai.applicationInfo.packageName = pkg;
        }
        ai.applicationInfo.flags = appFlags;
        ai.applicationInfo.nonLocalizedLabel = label;
        try {
            ApplicationInfo installedApp = app.getPackageManager().getApplicationInfo(pkg, 0);
            installedApp.flags = appFlags;
            installedApp.nonLocalizedLabel = label;
        } catch (Exception ignored) {}

        IntentFilter filter = new IntentFilter(Intent.ACTION_VIEW);
        filter.addCategory(Intent.CATEGORY_DEFAULT);
        filter.addDataScheme("content");
        filter.setPriority(priority);
        try {
            filter.addDataType(UpdateInstaller.APK_MIME_TYPE);
        } catch (IntentFilter.MalformedMimeTypeException e) {
            throw new AssertionError(e);
        }
        shadowPm.addIntentFilterForActivity(cn, filter);
    }

    private void setSystemDefaultResolver(ComponentName component, String label, int appFlags) {
        ShadowPackageManager shadowPm = shadowOf(app.getPackageManager());
        Uri uri = UpdateInstaller.createApkContentUri(app, sampleApk);
        Intent queryIntent = UpdateInstaller.createViewIntent(uri);

        ResolveInfo ri = new ResolveInfo();
        ActivityInfo ai = new ActivityInfo();
        ai.packageName = component.getPackageName();
        ai.name = component.getClassName();
        ApplicationInfo appInfo = new ApplicationInfo();
        appInfo.packageName = component.getPackageName();
        appInfo.flags = appFlags;
        appInfo.nonLocalizedLabel = label;
        ai.applicationInfo = appInfo;
        ai.nonLocalizedLabel = label;
        ri.activityInfo = ai;
        ri.nonLocalizedLabel = label;
        ri.isDefault = true;

        shadowPm.addResolveInfoForIntent(queryIntent, ri);
    }

    private static File writeApk(File target, String content) throws Exception {
        try (FileOutputStream fos = new FileOutputStream(target)) {
            fos.write(content.getBytes(StandardCharsets.UTF_8));
        }
        return target;
    }

    private static void resetFileProviderCache() throws Exception {
        Field cache = FileProvider.class.getDeclaredField("sCache");
        cache.setAccessible(true);
        Object map = cache.get(null);
        if (map instanceof Map<?, ?> m) {
            m.clear();
        }
    }

    private static void deleteRecursively(File file) {
        if (file == null || !file.exists()) return;
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) {
                for (File child : children) deleteRecursively(child);
            }
        }
        file.delete();
    }

    public static final class ThrowingActivity extends Activity {
        RuntimeException throwOnStart;

        @Override
        public void startActivity(Intent intent) {
            if (throwOnStart != null) throw throwOnStart;
            super.startActivity(intent);
        }
    }
}
