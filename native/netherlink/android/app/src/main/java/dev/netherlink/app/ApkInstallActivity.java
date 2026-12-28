package dev.netherlink.app;

import android.app.Activity;
import android.app.NotificationManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Bundle;
import android.provider.Settings;
import android.util.Log;
import android.widget.Toast;

import java.io.File;

/**
 * 电脑端推送连接器更新包后的安装跳板 Activity：
 * 自动核验包名一致性与「安装未知应用」权限，授权完成后无缝拉起系统 APK 安装界面。
 */
public final class ApkInstallActivity extends Activity {
    public static final String EXTRA_APK_NAME = "apk_name";
    public static final int UPDATE_NOTIFICATION_ID = 2;

    private static final String TAG = "NetherLink";
    private static final int REQUEST_UNKNOWN_APP_SOURCES = 201;

    private String pendingApkName;
    private boolean requestedInstallPermission;

    public static Intent createIntent(Context context, String apkName) {
        return new Intent(context, ApkInstallActivity.class)
                .putExtra(EXTRA_APK_NAME, apkName)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (savedInstanceState != null) {
            pendingApkName = savedInstanceState.getString(EXTRA_APK_NAME);
            requestedInstallPermission = savedInstanceState.getBoolean("requested_perm", false);
        }
        handleInstallIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        requestedInstallPermission = false;
        handleInstallIntent(intent);
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (pendingApkName != null) {
            outState.putString(EXTRA_APK_NAME, pendingApkName);
        }
        outState.putBoolean("requested_perm", requestedInstallPermission);
    }

    private void handleInstallIntent(Intent intent) {
        String apkName = intent != null ? intent.getStringExtra(EXTRA_APK_NAME) : pendingApkName;
        if (!UpdateApkProvider.isSafeApkName(apkName)) {
            finishQuietly();
            return;
        }
        File apkFile = new File(UpdateApkProvider.inboxDir(this), apkName);
        if (!isValidSelfUpdateApk(this, apkFile)) {
            Toast.makeText(this, "更新安装包不存在或已失效，请在 VS Code 重新推送", Toast.LENGTH_SHORT).show();
            cancelUpdateNotification(this);
            finishQuietly();
            return;
        }

        pendingApkName = apkName;
        if (getPackageManager().canRequestPackageInstalls()) {
            launchSystemInstaller(apkName);
            return;
        }

        if (!requestedInstallPermission) {
            requestedInstallPermission = true;
            Toast.makeText(this, "请开启「允许来自此来源的应用」以完成连接器更新", Toast.LENGTH_LONG).show();
            try {
                Intent settingsIntent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName())
                );
                startActivityForResult(settingsIntent, REQUEST_UNKNOWN_APP_SOURCES);
                return;
            } catch (ActivityNotFoundException | SecurityException e) {
                Log.w(TAG, "ACTION_MANAGE_UNKNOWN_APP_SOURCES unavailable, delegating to system installer", e);
                launchSystemInstaller(apkName);
                return;
            }
        }

        Toast.makeText(this, "未授予安装权限，可下拉通知栏点击继续安装连接器更新", Toast.LENGTH_SHORT).show();
        finishQuietly();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQUEST_UNKNOWN_APP_SOURCES) {
            return;
        }
        if (pendingApkName != null && getPackageManager().canRequestPackageInstalls()) {
            launchSystemInstaller(pendingApkName);
        } else {
            Toast.makeText(this, "未授予安装权限，可下拉通知栏点击继续安装连接器更新", Toast.LENGTH_SHORT).show();
            finishQuietly();
        }
    }

    private void launchSystemInstaller(String apkName) {
        Uri apkUri = UpdateApkProvider.uriForFileName(this, apkName);
        Intent installIntent = new Intent(Intent.ACTION_VIEW)
                .setDataAndType(apkUri, UpdateApkProvider.MIME_APK)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            startActivity(installIntent);
            cancelUpdateNotification(this);
        } catch (ActivityNotFoundException | SecurityException e) {
            Log.e(TAG, "Failed to launch system package installer", e);
            Toast.makeText(this, "无法调起系统安装器: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
        finishQuietly();
    }

    private void finishQuietly() {
        if (!isFinishing()) {
            finish();
            overridePendingTransition(0, 0);
        }
    }

    public static boolean isValidSelfUpdateApk(Context context, File apkFile) {
        if (apkFile == null || !apkFile.isFile() || apkFile.length() <= 0) {
            return false;
        }
        PackageInfo info = context.getPackageManager().getPackageArchiveInfo(apkFile.getAbsolutePath(), 0);
        return info != null && context.getPackageName().equals(info.packageName);
    }

    public static void cancelUpdateNotification(Context context) {
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm != null) {
            nm.cancel(UPDATE_NOTIFICATION_ID);
        }
    }
}
