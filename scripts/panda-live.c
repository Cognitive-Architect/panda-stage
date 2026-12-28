// Optional one-shot client for descriptors written by the desktop editor.
// The full .cmd client still owns discovery, streams, writes and other commands.
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

static int consume(char **text, const char *token) {
    size_t n = strlen(token);
    if (strncmp(*text, token, n)) return 0;
    *text += n;
    return 1;
}

// Accept both compact descriptor versions. Never forward caller-supplied
// command JSON, a different host, or a malformed credential.
static int descriptor(const wchar_t *path, unsigned short *port, char key[65]) {
    char buffer[512], *p = buffer, *end;
    FILE *file = _wfopen(path, L"rb");
    if (!file) return 0;
    size_t size = fread(buffer, 1, sizeof buffer, file);
    int valid = feof(file) && !ferror(file);
    fclose(file);
    if (!valid || size >= sizeof buffer) return 0;
    buffer[size] = 0;
    if (!consume(&p, "{\"protocol\":1,\"port\":") || *p < '1' || *p > '9') return 0;
    unsigned long number = strtoul(p, &end, 10);
    if (number > 65535) return 0;
    *port = (unsigned short)number;
    p = end;
    if (consume(&p, ",\"processId\":")) {
        if (*p < '1' || *p > '9') return 0;
        p += strspn(p, "0123456789");
    }
    if (!consume(&p, ",\"credential\":\"") || strspn(p, "0123456789abcdef") != 64 ||
        (size_t)(buffer + size - p) != 66 || strcmp(p + 64, "\"}")) return 0;
    memcpy(key, p, 64);
    key[64] = 0;
    return 1;
}

static int exchange(SOCKET sock, unsigned short port, const char *key) {
    struct sockaddr_in address = {0};
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    address.sin_port = htons(port);
    DWORD timeout = 5000;
    if (setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, (const char *)&timeout, sizeof timeout) ||
        setsockopt(sock, SOL_SOCKET, SO_SNDTIMEO, (const char *)&timeout, sizeof timeout) ||
        connect(sock, (const struct sockaddr *)&address, sizeof address)) return -1;

    char request[192];
    int length = sprintf(request, "{\"protocol\":1,\"credential\":\"%s\",\"command\":{\"name\":\"session.info\"}}\n", key);
    int sent = 0;
    while (sent < length) {
        int n = send(sock, request + sent, length - sent, 0);
        if (n <= 0) return -1;
        sent += n;
    }
    static char reply[16384];
    int used = 0;
    while (used < (int)sizeof(reply) - 1) {
        int n = recv(sock, reply + used, (int)sizeof(reply) - 1 - used, 0);
        if (n <= 0) return -1;
        used += n;
        if (reply[used - 1] == '\n') break;
    }
    reply[used] = 0;
    char *cursor = reply;
    int ok = consume(&cursor, "{\"ok\":true,");
    if ((!ok && !consume(&cursor, "{\"ok\":false,")) || reply[used - 2] != '}' ||
        strchr(reply, '\n') != reply + used - 1 || strstr(reply, key)) return -1;
    return fwrite(reply, 1, used, stdout) == (size_t)used && !fflush(stdout) ? (ok ? 0 : 1) : -1;
}

int wmain(int argc, wchar_t **argv) {
    unsigned short port;
    char key[65];
    WSADATA data;
    int result = -1;
    if (argc == 4 && !wcscmp(argv[1], L"--session-file") && !wcscmp(argv[3], L"session.info") &&
        descriptor(argv[2], &port, key) && !WSAStartup(MAKEWORD(2, 2), &data)) {
        SOCKET sock = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        if (sock != INVALID_SOCKET) {
            result = exchange(sock, port, key);
            closesocket(sock);
        }
        WSACleanup();
    }
    if (result >= 0) return result;
    puts("{\"ok\":false,\"code\":\"CLI_ERROR\",\"message\":\"Use --session-file <current file> session.info or use panda-live.cmd.\"}");
    return 1;
}
