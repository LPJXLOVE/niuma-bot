package dev.openbot.mobile;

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
import java.util.List;

public final class LocalFileProvider extends ContentProvider {
    static final String AUTHORITY = "dev.openbot.mobile.fileprovider";
    static final String CACHE_DIR = "openbot_media";

    static File cacheRoot(Context context) {
        File dir = new File(context.getCacheDir(), CACHE_DIR);
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    static Uri uriFor(Context context, File file) throws IOException {
        File root = cacheRoot(context).getCanonicalFile();
        File target = file.getCanonicalFile();
        String rootPath = root.getPath() + File.separator;
        if (!target.getPath().startsWith(rootPath)) {
            throw new SecurityException("Refusing to share file outside media cache.");
        }
        String relative = target.getPath().substring(rootPath.length());
        Uri.Builder builder = new Uri.Builder().scheme("content").authority(AUTHORITY);
        for (String segment : relative.split(java.util.regex.Pattern.quote(File.separator))) {
            if (!segment.isEmpty()) builder.appendPath(segment);
        }
        return builder.build();
    }

    private File resolve(Uri uri) throws FileNotFoundException {
        Context context = getContext();
        if (context == null) throw new FileNotFoundException("Provider not attached.");
        List<String> segments = uri.getPathSegments();
        if (segments == null || segments.isEmpty()) throw new FileNotFoundException("Empty path.");
        File current = cacheRoot(context);
        for (String segment : segments) {
            if (segment.isEmpty() || segment.equals(".") || segment.equals("..") || segment.contains("/")) {
                throw new FileNotFoundException("Invalid path segment.");
            }
            current = new File(current, segment);
        }
        try {
            File root = cacheRoot(context).getCanonicalFile();
            File resolved = current.getCanonicalFile();
            String prefix = root.getPath() + File.separator;
            if (!resolved.getPath().startsWith(prefix) || !resolved.isFile()) {
                throw new FileNotFoundException("File not found.");
            }
            return resolved;
        } catch (IOException error) {
            throw new FileNotFoundException(error.getMessage());
        }
    }

    @Override public boolean onCreate() { return true; }

    @Override public String getType(Uri uri) {
        try {
            File file = resolve(uri);
            return MediaItem.mimeTypeForName(file.getName());
        } catch (FileNotFoundException ignored) {
            return "application/octet-stream";
        }
    }

    @Override public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        try {
            File file = resolve(uri);
            String[] cols = projection != null && projection.length > 0
                    ? projection
                    : new String[] {OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
            MatrixCursor cursor = new MatrixCursor(cols, 1);
            Object[] row = new Object[cols.length];
            for (int i = 0; i < cols.length; i++) {
                if (OpenableColumns.DISPLAY_NAME.equals(cols[i])) row[i] = file.getName();
                else if (OpenableColumns.SIZE.equals(cols[i])) row[i] = file.length();
            }
            cursor.addRow(row);
            return cursor;
        } catch (FileNotFoundException ignored) {
            return null;
        }
    }

    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        boolean write = mode != null && (mode.contains("w") || mode.contains("t"));
        if (!write) return ParcelFileDescriptor.open(resolve(uri), ParcelFileDescriptor.MODE_READ_ONLY);
        File target = resolve(uri);
        File cameraDir = new File(cacheRoot(getContext()), "camera");
        try {
            if (!target.getCanonicalPath().startsWith(cameraDir.getCanonicalPath() + File.separator)) {
                throw new SecurityException("Write access is only allowed for camera captures.");
            }
        } catch (IOException error) {
            throw new FileNotFoundException(error.getMessage());
        }
        return ParcelFileDescriptor.open(target, ParcelFileDescriptor.MODE_READ_WRITE);
    }

    @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
    @Override public int delete(Uri uri, String selection, String[] selectionArgs) { throw new UnsupportedOperationException(); }
    @Override public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) { throw new UnsupportedOperationException(); }
}
