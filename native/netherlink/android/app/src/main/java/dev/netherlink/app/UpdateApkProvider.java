package dev.netherlink.app;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.Locale;

/**
 * 连接器自更新专用只读 ContentProvider：
 * 仅允许系统包安装器只读读取 <filesDir>/nl/inbox/ 目录下的 .apk 更新包，拒绝一切目录逃逸与写入操作。
 */
public final class UpdateApkProvider extends ContentProvider {
    public static final String MIME_APK = "application/vnd.android.package-archive";
    private static final String[] DEFAULT_COLUMNS = {
            OpenableColumns.DISPLAY_NAME,
            OpenableColumns.SIZE
    };

    public static String authority(Context context) {
        return context.getPackageName() + ".update_provider";
    }

    public static Uri uriForFileName(Context context, String fileName) {
        return new Uri.Builder()
                .scheme("content")
                .authority(authority(context))
                .appendPath(fileName)
                .build();
    }

    public static File inboxDir(Context context) {
        return new File(context.getFilesDir(), "nl/inbox");
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        File target = resolveSafeApkFile(uri);
        if (target == null) {
            return null;
        }
        String[] cols = (projection != null && projection.length > 0) ? projection : DEFAULT_COLUMNS;
        String[] finalCols = new String[cols.length];
        Object[] values = new Object[cols.length];
        int count = 0;
        for (String col : cols) {
            if (OpenableColumns.DISPLAY_NAME.equals(col)) {
                finalCols[count] = OpenableColumns.DISPLAY_NAME;
                values[count] = target.getName();
                count++;
            } else if (OpenableColumns.SIZE.equals(col)) {
                finalCols[count] = OpenableColumns.SIZE;
                values[count] = target.length();
                count++;
            }
        }
        String[] trimmedCols = new String[count];
        Object[] trimmedVals = new Object[count];
        System.arraycopy(finalCols, 0, trimmedCols, 0, count);
        System.arraycopy(values, 0, trimmedVals, 0, count);
        MatrixCursor cursor = new MatrixCursor(trimmedCols, 1);
        cursor.addRow(trimmedVals);
        return cursor;
    }

    @Override
    public String getType(Uri uri) {
        return MIME_APK;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (mode != null && !"r".equals(mode)) {
            throw new SecurityException("UpdateApkProvider is read-only");
        }
        File target = resolveSafeApkFile(uri);
        if (target == null) {
            throw new FileNotFoundException("APK not found: " + uri);
        }
        return ParcelFileDescriptor.open(target, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    private File resolveSafeApkFile(Uri uri) {
        Context ctx = getContext();
        if (ctx == null || uri == null) {
            return null;
        }
        String name = uri.getLastPathSegment();
        if (!isSafeApkName(name)) {
            return null;
        }
        try {
            File inbox = inboxDir(ctx).getCanonicalFile();
            File candidate = new File(inbox, name).getCanonicalFile();
            String inboxPrefix = inbox.getPath().endsWith(File.separator)
                    ? inbox.getPath()
                    : inbox.getPath() + File.separator;
            if (!candidate.getPath().startsWith(inboxPrefix) || !candidate.isFile()) {
                return null;
            }
            return candidate;
        } catch (IOException ignored) {
            return null;
        }
    }

    public static boolean isSafeApkName(String name) {
        if (name == null || name.isEmpty() || name.length() > 128) {
            return false;
        }
        if (name.contains("/") || name.contains("\\") || name.contains("..")) {
            return false;
        }
        return name.toLowerCase(Locale.ROOT).endsWith(".apk");
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        return null;
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        return 0;
    }
}
