package dev.netherlink.game;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.Environment;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import android.webkit.MimeTypeMap;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;

/**
 * 宿主只读 FileProvider：兼容 dev 版通过 ${applicationId}.provider 生成的沙盒内文件 URI，
 * 严格限制 canonicalPath 位于应用自身的 files/cache/externalFiles/externalCache 目录内，拒绝写入与目录逃逸。
 */
public final class HostFileProvider extends ContentProvider {
    private static final String[] DEFAULT_COLUMNS = {
            OpenableColumns.DISPLAY_NAME,
            OpenableColumns.SIZE
    };

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] args, String sortOrder) {
        File target = resolveSafeSandboxFile(uri);
        if (target == null || !target.isFile()) {
            return null;
        }
        String[] cols = projection != null && projection.length > 0 ? projection : DEFAULT_COLUMNS;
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
        File target = resolveSafeSandboxFile(uri);
        String name = target != null ? target.getName() : (uri != null ? uri.getLastPathSegment() : null);
        if (name != null) {
            int dot = name.lastIndexOf('.');
            if (dot >= 0 && dot + 1 < name.length()) {
                String ext = name.substring(dot + 1).toLowerCase();
                String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
                if (mime != null) {
                    return mime;
                }
            }
        }
        return "application/octet-stream";
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (mode != null && !"r".equals(mode)) {
            throw new SecurityException("HostFileProvider is read-only");
        }
        File target = resolveSafeSandboxFile(uri);
        if (target == null || !target.isFile()) {
            throw new FileNotFoundException("File not found: " + uri);
        }
        return ParcelFileDescriptor.open(target, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    private File resolveSafeSandboxFile(Uri uri) {
        Context ctx = getContext();
        if (ctx == null || uri == null) {
            return null;
        }
        String encodedPath = uri.getEncodedPath();
        if (encodedPath == null || encodedPath.isEmpty()) {
            return null;
        }
        String decoded = Uri.decode(encodedPath);
        while (decoded.startsWith("/")) {
            decoded = decoded.substring(1);
        }
        if (decoded.isEmpty()) {
            return null;
        }

        int slash = decoded.indexOf('/');
        String tag = slash > 0 ? decoded.substring(0, slash) : "";
        String rel = slash > 0 && slash + 1 < decoded.length() ? decoded.substring(slash + 1) : decoded;

        List<File> allowedRoots = collectAllowedRoots(ctx);
        File candidate = mapTaggedFile(ctx, tag, rel, decoded);
        if (candidate != null && isInsideAllowedRoots(candidate, allowedRoots)) {
            return candidate;
        }
        for (File root : allowedRoots) {
            File fallback = new File(root, rel);
            if (fallback.exists() && isInsideAllowedRoots(fallback, allowedRoots)) {
                return fallback;
            }
        }
        return null;
    }

    private static List<File> collectAllowedRoots(Context ctx) {
        List<File> roots = new ArrayList<>();
        addCanonicalIfNotNull(roots, ctx.getFilesDir());
        addCanonicalIfNotNull(roots, ctx.getCacheDir());
        addCanonicalIfNotNull(roots, ctx.getExternalFilesDir(null));
        addCanonicalIfNotNull(roots, ctx.getExternalCacheDir());
        File extRoot = Environment.getExternalStorageDirectory();
        if (extRoot != null) {
            addCanonicalIfNotNull(roots, new File(extRoot, "Android/data/" + ctx.getPackageName()));
        }
        return roots;
    }

    private static void addCanonicalIfNotNull(List<File> list, File dir) {
        if (dir == null) {
            return;
        }
        try {
            list.add(dir.getCanonicalFile());
        } catch (IOException ignored) {
            // ignore
        }
    }

    private static File mapTaggedFile(Context ctx, String tag, String rel, String fullDecoded) {
        switch (tag) {
            case "internal_files":
                return new File(ctx.getFilesDir(), rel);
            case "internal_cache":
                return new File(ctx.getCacheDir(), rel);
            case "external_app_files": {
                File base = ctx.getExternalFilesDir(null);
                return base != null ? new File(base, rel) : null;
            }
            case "external_app_cache": {
                File base = ctx.getExternalCacheDir();
                return base != null ? new File(base, rel) : null;
            }
            case "files_root": {
                File ext = Environment.getExternalStorageDirectory();
                return ext != null ? new File(new File(ext, "Android/data/" + ctx.getPackageName()), rel) : null;
            }
            case "external_storage_root": {
                File ext = Environment.getExternalStorageDirectory();
                return ext != null ? new File(ext, rel) : null;
            }
            case "files":
                return new File("/", rel);
            default:
                return new File("/", fullDecoded);
        }
    }

    private static boolean isInsideAllowedRoots(File file, List<File> allowedRoots) {
        try {
            String canonical = file.getCanonicalPath();
            String name = file.getName();
            // 拒绝访问存放配对私钥、连接凭据与设备标识的 agent 内部敏感目录及文件
            if (canonical.contains("/no_backup/")
                    || canonical.contains("/shared_prefs/")
                    || canonical.contains("/files/agent/")
                    || canonical.endsWith("/files/agent")
                    || "pc-link.json".equals(name)
                    || "device-id.txt".equals(name)) {
                return false;
            }
            for (File root : allowedRoots) {
                String rootPath = root.getPath();
                if (canonical.equals(rootPath)
                        || canonical.startsWith(rootPath.endsWith(File.separator) ? rootPath : rootPath + File.separator)) {
                    return true;
                }
            }
        } catch (IOException ignored) {
            return false;
        }
        return false;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        return null;
    }

    @Override
    public int delete(Uri uri, String selection, String[] args) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] args) {
        return 0;
    }
}
