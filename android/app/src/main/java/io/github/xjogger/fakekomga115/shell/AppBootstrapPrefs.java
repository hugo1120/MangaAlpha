package io.github.xjogger.fakekomga115.shell;

import android.content.Context;
import android.content.SharedPreferences;

import io.github.xjogger.fakekomga115.ReaderService;

import java.io.File;

public final class AppBootstrapPrefs {
    public enum Mode { UNSET, REMOTE, LOCAL }

    private final SharedPreferences prefs;

    public AppBootstrapPrefs(Context context) {
        prefs = context.getSharedPreferences("bootstrap", Context.MODE_PRIVATE);
    }

    public Mode mode() {
        try {
            return Mode.valueOf(prefs.getString("mode", Mode.UNSET.name()));
        } catch (IllegalArgumentException ignored) {
            return Mode.UNSET;
        }
    }

    public String remoteUrl() {
        return prefs.getString("remoteUrl", "");
    }

    public void useRemote(String address) {
        String url = ServerOrigin.parse(address).url;
        prefs.edit().putString("remoteUrl", url).putString("mode", Mode.REMOTE.name()).apply();
    }

    public void useLocal() {
        prefs.edit().putString("mode", Mode.LOCAL.name()).apply();
    }

    public void listen(SharedPreferences.OnSharedPreferenceChangeListener listener) {
        prefs.registerOnSharedPreferenceChangeListener(listener);
    }

    public void unlisten(SharedPreferences.OnSharedPreferenceChangeListener listener) {
        prefs.unregisterOnSharedPreferenceChangeListener(listener);
    }

    public static boolean hasExistingLibrary(Context context) {
        File files = context.getFilesDir();
        return new File(files, "library/fake-komga-115.db").exists()
                || new File(files, "data/mangaalpha.db").exists()
                || context.getSharedPreferences(ReaderService.PREFS, Context.MODE_PRIVATE).contains(ReaderService.KEY_PORT);
    }
}
