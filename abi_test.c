/* Standalone ABI harness: dlopens the plugin exactly like CLIProxyAPI's
   pluginhost does, then drives register/identifier/describe/fetch.
   Proves the C ABI contract and the quota JSON without needing CPA's key. */
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>

typedef struct { void* ptr; size_t len; } cliproxy_buffer;
typedef int (*host_call_fn)(void*, const char*, const uint8_t*, size_t, cliproxy_buffer*);

typedef struct { uint32_t abi_version; void* host_ctx; host_call_fn call; void (*free_buffer)(void*, size_t); } cliproxy_host_api;
typedef int (*plugin_call_fn)(char*, uint8_t*, size_t, cliproxy_buffer*);
typedef void (*plugin_free_fn)(void*, size_t);
typedef void (*plugin_shutdown_fn)(void);
typedef struct { uint32_t abi_version; plugin_call_fn call; plugin_free_fn free_buffer; plugin_shutdown_fn shutdown; } cliproxy_plugin_api;

typedef int (*init_fn)(cliproxy_host_api*, cliproxy_plugin_api*);

/* The host callback is never used by a quota-only plugin; provide a stub. */
static int host_stub(void* ctx, const char* m, const uint8_t* r, size_t l, cliproxy_buffer* out) {
    (void)ctx; (void)m; (void)r; (void)l;
    if (out) { out->ptr = NULL; out->len = 0; }
    return 1;
}
static void host_free(void* p, size_t l) { (void)l; free(p); }

static int call(plugin_call_fn fn, const char* method, const char* body) {
    cliproxy_buffer res = {0};
    size_t len = body ? strlen(body) : 0;
    int rc = fn((char*)method, (uint8_t*)(body ? body : ""), len, &res);
    printf("\n--> %s\n    rc=%d\n", method, rc);
    if (res.ptr && res.len) {
        printf("    %.*s\n", (int)res.len, (char*)res.ptr);
        fn == NULL;
    }
    if (res.ptr) free(res.ptr);
    return rc;
}

int main(int argc, char** argv) {
    if (argc < 3) { fprintf(stderr, "usage: %s <plugin.so> <api_key>\n", argv[0]); return 2; }

    void* h = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
    if (!h) { fprintf(stderr, "dlopen: %s\n", dlerror()); return 1; }

    init_fn init = (init_fn)dlsym(h, "cliproxy_plugin_init");
    if (!init) { fprintf(stderr, "dlsym cliproxy_plugin_init: %s\n", dlerror()); dlclose(h); return 1; }

    cliproxy_host_api host = {0};
    host.abi_version = 1;
    host.host_ctx = NULL;
    host.call = host_stub;
    host.free_buffer = host_free;

    cliproxy_plugin_api plugin = {0};
    if (init(&host, &plugin) != 0) { fprintf(stderr, "init returned non-zero\n"); dlclose(h); return 1; }
    printf("abi_version=%u call=%s\n", plugin.abi_version, plugin.call ? "ok" : "NULL");

    call(plugin.call, "plugin.register", "{}");
    call(plugin.call, "quota.identifier", "{}");
    call(plugin.call, "quota.describe", "{}");

    /* Fetch with the credential attributes CPA passes for a compat auth:
       api_key is the loopback shim token and base_url the compat channel URL. */
    char fetch[4096];
    snprintf(fetch, sizeof(fetch),
        "{\"auth_index\":\"test\",\"auth_id\":\"openai-compatible-commandcode:test\","
        "\"provider\":\"openai-compatible-commandcode\","
        "\"attributes\":{\"api_key\":\"%s\",\"base_url\":\"http://127.0.0.1:18611/v1\",\"compat_name\":\"commandcode\"}}", argv[2]);
    call(plugin.call, "quota.fetch", fetch);

    /* Negative case: no base_url on the credential. */
    call(plugin.call, "quota.fetch", "{\"provider\":\"openai-compatible-commandcode\",\"attributes\":{}}");

    /* auth.parse: does the plugin claim a commandcode auth file and carry base_url? */
    {
        const char* filejson = "{\"type\":\"commandcode\",\"label\":\"Command Code (Go plan)\",\"base_url\":\"http://127.0.0.1:18611/v1\",\"api_key\":\"commandcode-local\"}";
        char b64[2048]; size_t bl = strlen(filejson), i;
        const char* tab = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        size_t o = 0;
        for (i = 0; i + 2 < bl; i += 3) {
            unsigned v = (unsigned char)filejson[i]<<16 | (unsigned char)filejson[i+1]<<8 | (unsigned char)filejson[i+2];
            b64[o++]=tab[(v>>18)&63]; b64[o++]=tab[(v>>12)&63]; b64[o++]=tab[(v>>6)&63]; b64[o++]=tab[v&63];
        }
        if (i < bl) {
            unsigned v = (unsigned char)filejson[i]<<16;
            int rem = (int)(bl - i);
            if (rem == 2) v |= (unsigned char)filejson[i+1]<<8;
            b64[o++]=tab[(v>>18)&63]; b64[o++]=tab[(v>>12)&63];
            b64[o++] = (rem == 2) ? tab[(v>>6)&63] : '=';
            b64[o++] = '=';
        }
        b64[o]=0;
        char req[4096];
        /* CPA marshals AuthParseRequest without json tags, so the wire keys are
           the Go field names. */
        snprintf(req, sizeof(req),
            "{\"Provider\":\"commandcode\",\"Path\":\"/tmp/commandcode.json\","
            "\"FileName\":\"commandcode.json\",\"RawJSON\":\"%s\"}", b64);
        call(plugin.call, "auth.parse", req);
    }

    /* Unsupported op. */
    call(plugin.call, "quota.reset", "{}");
    call(plugin.call, "bogus.method", "{}");

    if (plugin.shutdown) plugin.shutdown();
    dlclose(h);
    return 0;
}
