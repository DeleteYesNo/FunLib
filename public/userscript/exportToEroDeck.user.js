// ==UserScript==
// @name         EroDeck Thread Exporter
// @namespace    http://tampermonkey.net/
// @version      1.1
// @description  Adds an EroDeck-styled export button to EroScripts threads
// @match        https://discuss.eroscripts.com/t/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    // Constants
    const ERODECK_IMPORT_URL = 'http://localhost:3000/api/import';
    const TOAST_DURATION = 5000;

    // Common video host domains (add more as needed)
    const VIDEO_HOST_DOMAINS = [
        'pornhub.com',
        'pmvhaven.com',
        'rule34video.com',
        'iwara.tv',
        'pixeldrain.com',
        'mega.co.nz',
        'vimeo.com',
        'youtube.com',
        'youtu.be', // Youtube shortened links
        'porntrex.com',
        'faptap.net',
        'mega.nz',
        'hanime.tv',
        'hanime1.me',
        'gofile.io',
        'vrporn.com',
    ];

    // Common video file extensions (add more as needed)
    const VIDEO_EXTENSIONS = [
        'mp4',
        'mkv',
        'mov',
        'webm',
        'avi',
        'wmv',
        'flv',
    ];

    // Styles
    const styles = `
        .erodeck-toast {
            position: fixed;
            top: 20px;
            right: 20px;
            padding: 12px 20px;
            border-radius: 6px;
            z-index: 9999;
            box-shadow: 0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1);
            font-family: system-ui, -apple-system, sans-serif;
            font-size: 14px;
            font-weight: 500;
            display: flex;
            align-items: center;
            gap: 8px;
            animation: erodeck-toast-in 0.2s ease-out;
        }

        .erodeck-toast.error {
            background-color: rgb(239 68 68);
            color: white;
        }

        .erodeck-toast.success {
            background-color: rgb(34 197 94);
            color: white;
        }

        .erodeck-export-btn {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            padding: 0;
            width: 40px;
            height: 40px;
            color: var(--primary);
            background: none;
            border: none;
            cursor: pointer;
            transition: all 0.2s;
            position: relative;
        }

        .erodeck-export-btn:hover {
            color: var(--primary-hover);
        }

        .erodeck-export-btn:disabled {
            opacity: 0.7;
            cursor: not-allowed;
        }

        .erodeck-export-btn .spinner {
            position: absolute;
            inset: 0;
            margin: auto;
            width: 24px;
            height: 24px;
            border: 2px solid currentColor;
            border-radius: 50%;
            border-top-color: transparent;
        }

        .erodeck-export-btn .spinner::after {
            content: '';
            position: absolute;
            inset: -2px;
            border: 2px solid currentColor;
            border-radius: 50%;
            border-top-color: transparent;
            animation: erodeck-spin 0.8s linear infinite;
        }

        .erodeck-export-btn.loading .icon {
            opacity: 0;
        }

        @keyframes erodeck-spin {
            from { transform: rotate(0deg); }
            to { transform: rotate(360deg); }
        }

        @keyframes erodeck-toast-in {
            from { transform: translateY(-100%); opacity: 0; }
            to { transform: translateY(0); opacity: 1; }
        }
    `;

    // Add styles to document
    const styleSheet = document.createElement('style');
    styleSheet.textContent = styles;
    document.head.appendChild(styleSheet);

    // Toast notification system
    const Toast = {
        show(message, type = 'success') {
            const toast = document.createElement('div');
            toast.className = `erodeck-toast ${type}`;

            const icon = document.createElement('span');
            icon.innerHTML = type === 'success'
                ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 6L9 17l-5-5"/></svg>'
                : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12"/></svg>';

            toast.appendChild(icon);
            toast.appendChild(document.createTextNode(message));
            document.body.appendChild(toast);

            setTimeout(() => {
                toast.style.animation = 'erodeck-toast-out 0.2s ease-in forwards';
                setTimeout(() => toast.remove(), 200);
            }, TOAST_DURATION);
        },

        success(message) {
            this.show(message, 'success');
        },

        error(message) {
            this.show(message, 'error');
        }
    };

    // Thread data handling
    const ThreadExporter = {
        async export() {
            const threadUrl = window.location.href.replace(/\/$/, '');
            const jsonUrl = `${threadUrl}.json`;

            try {
                console.log('Userscript: Fetching thread JSON from:', jsonUrl);
                const response = await fetch(jsonUrl);
                if (!response.ok) throw `HTTP ${response.status}`;
                console.log('Userscript: Successfully fetched thread JSON.');

                const json = await response.json();
                const data = this.parseThreadJson(json);
                if (!data) throw 'No thread data found';
                console.log('Userscript: Parsed thread data:', data);

                const message = {
                    type: 'threadJsonData',
                    payload: data
                };

                console.log('Userscript: Sending import data to:', ERODECK_IMPORT_URL, 'with payload:', message);
                const importResponse = await fetch(ERODECK_IMPORT_URL, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(message)
                });

                console.log('Userscript: Received response from import endpoint:', importResponse.status);

                if (!importResponse.ok) {
                    const errorText = await importResponse.text();
                    throw `Import failed: ${importResponse.status} - ${errorText}`;
                }

                const result = await importResponse.json();
                console.log('✅ Userscript: Thread data sent to EroDeck!', result);
                Toast.success('Thread data sent to EroDeck successfully!');
            } catch (err) {
                console.error('❌ Userscript: Failed to send thread data:', err);
                Toast.error(`Failed to send to EroDeck: ${err}`);
            }
        },

        parseThreadJson(json) {
            if (!json?.post_stream?.posts?.length) return null;
            const firstPost = json.post_stream.posts[0];
            const rawAvatar = firstPost.avatar_template || '';
            const avatarUrl = rawAvatar
                ? new URL(rawAvatar.replace('{size}', '128'), window.location.origin).href
                : '';

            return {
                threadURL: window.location.href.replace(/\/$/, ''),
                threadID: +json.id,
                threadSlug: json.slug || '',
                threadName: json.title || '',
                threadTags: json.tags || [],
                threadPostDate: firstPost.created_at || '',
                threadCategory: +json.category_id,
                threadOPName: firstPost.username || '',
                threadOPAvatarURL: avatarUrl,
                thumbnailUrl: this.extractThumbnail(firstPost.cooked),
                videoLinks: this.extractVideoLinks(firstPost.cooked),
                funscriptLinks: this.extractLinks(firstPost.cooked, ['funscript'], [
                    '.pitch.funscript',
                    '.roll.funscript',
                    '.surge.funscript',
                    '.sway.funscript',
                    '.twist.funscript'
                ], true)
            };
        },

        extractLinks(html, extensions, excludeTextSuffixes = [], stripExtension = false) {
            const result = {};
            const temp = document.createElement('div');
            temp.innerHTML = html;
            temp.querySelectorAll('a').forEach(a => {
                const href = a.href;
                if (!href) return;
                const ext = href.split('.').pop().split('?')[0].toLowerCase();
                if (!extensions.includes(ext)) return;

                let label = (a.textContent || '').trim();
                if (excludeTextSuffixes.some(suf => label.toLowerCase().endsWith(suf))) return;

                if (stripExtension && label.toLowerCase().endsWith(`.${ext}`)) {
                    label = label.slice(0, -(`.${ext}`.length));
                }

                result[label || ext] = href;
            });
            return result;
        },

        extractThumbnail(html) {
            const temp = document.createElement('div');
            temp.innerHTML = html;
            for (const img of temp.querySelectorAll('img')) {
                // Skip images with the class 'emoji'
                if (img.classList.contains('emoji')) {
                    continue;
                }
                const src = img.src || '';
                if (!src.includes('framed_picture.png')) return src;
            }
            return '';
        },

        // New function to extract video links based on hosts and extensions
        extractVideoLinks(html) {
            // Use an object to store results with URL as key to prevent duplicates
            const urlMap = {};
            const temp = document.createElement('div');
            temp.innerHTML = html;

            temp.querySelectorAll('a').forEach(a => {
                const href = a.href;
                if (!href) return;

                let isVideoLink = false;
                let label = (a.textContent || '').trim();

                try {
                    const url = new URL(href);
                    const hostname = url.hostname;
                    const pathname = url.pathname;

                    // Extract extension carefully, handling paths without dots or with query params
                    const parts = pathname.split('/');
                    const lastPart = parts[parts.length - 1];
                    const extMatch = lastPart.match(/\.([a-zA-Z0-9]+)(?:[?#]|$)/);
                    const ext = extMatch ? extMatch[1].toLowerCase() : null; // Use null if no clear extension

                    // Determine if it's a video link based on the new rules:
                    // If there's an extension, check *only* against VIDEO_EXTENSIONS.
                    // If there's no clear extension, check against host domains.
                    if (ext !== null) {
                        isVideoLink = VIDEO_EXTENSIONS.includes(ext);
                    } else {
                        isVideoLink = VIDEO_HOST_DOMAINS.some(domain => hostname.includes(domain));
                    }

                    // If the link text is the same as the href, use the hostname as the label
                    if (label === href) {
                        label = hostname;
                    }

                     // If the label is still empty after the initial trim and the URL is valid, try using the hostname
                    if (!label) {
                         label = url.hostname || 'Video Link'; // Fallback to hostname or generic label
                    }

                    // If it's identified as a video link and not already in the map, add it.
                    // If it is in the map, check if the new label is better (not just hostname or generic)
                    if (isVideoLink) {
                        if (!urlMap[href]) {
                            urlMap[href] = { url: href, label: label };
                        } else {
                            // Prioritize a more descriptive label over hostname/generic
                            const existingLabel = urlMap[href].label;
                            const isExistingLabelBasic = existingLabel === url.hostname || existingLabel === 'Video Link';
                            const isNewLabelBasic = label === url.hostname || label === 'Video Link';

                            if (isExistingLabelBasic && !isNewLabelBasic) {
                                urlMap[href].label = label; // Update with better label
                            } else if (!isExistingLabelBasic && !isNewLabelBasic && label !== existingLabel) {
                                // If both are descriptive but different, keep the existing one for simplicity.
                            }
                        }
                    }

                } catch (e) {
                    // Handle invalid URLs gracefully
                    console.error('Userscript: Invalid URL encountered:', href, e);
                    // Continue to next link even if one is invalid
                }
            });

            // Convert the map values back to the desired result format (label: url)
            const result = {};
            let labelCounts = {}; // To handle duplicate labels for different URLs

            Object.values(urlMap).forEach(item => {
                let baseLabel = item.label;
                let count = labelCounts[baseLabel] || 0;
                let uniqueLabel = baseLabel;

                // Ensure unique labels in the final result object
                while (result[uniqueLabel]) {
                    count++;
                    uniqueLabel = `${baseLabel}_${count}`;
                }

                labelCounts[baseLabel] = count;
                result[uniqueLabel] = item.url;
            });

            return result;
        }
    };

    // Button creation and management
    const ExportButton = {
        create() {
            const btn = document.createElement('button');
            btn.className = 'erodeck-export-btn btn no-text btn-icon btn-flat';
            btn.title = 'Export to EroDeck';

            const icon = document.createElement('span');
            icon.className = 'icon';
            icon.innerHTML = `
                <svg width="24" height="24" viewBox="0 0 301.11 253.2" xmlns="http://www.w3.org/2000/svg">
                    <g>
                        <path d="m246.53 34.18 10.428-15.462c2.0981-3.1108 6.2916-3.9262 9.4024-1.8281l0.27836 0.18774c3.1108 2.0981 3.9262 6.2916 1.8281 9.4024l-10.428 15.462c-2.0981 3.1108-6.2916 3.9262-9.4024 1.8281l-0.27836-0.18774c-3.1108-2.0981-3.9262-6.2916-1.8281-9.4024zm19.108 19.021 26.736-7.7948c3.573-1.0417 7.2881 0.99615 8.3298 4.5692l0.12477 0.42793c1.0417 3.573-0.99615 7.2881-4.5692 8.3298l-26.736 7.7948c-3.573 1.0417-7.2881-0.99615-8.3298-4.5692l-0.12476-0.42793c-1.0417-3.573 0.99614-7.2881 4.5692-8.3298zm5.2036 31.01 19.104 2.4195c3.7307 0.4725 6.3538 3.8563 5.8813 7.5871l-0.0384 0.30333c-0.47251 3.7307-3.8564 6.3538-7.5871 5.8813l-19.104-2.4195c-3.7308-0.47251-6.3538-3.8564-5.8813-7.5871l0.0384-0.30333c0.4725-3.7308 3.8564-6.3538 7.5871-5.885z" fill="currentColor" fill-opacity="0.4"/>
                        <path d="m230.74 47.102c7.513 2.241 15.03 7.73 18.718 13.88 3.686 6.15 4.984 15.367 3.42 23.05l-36.653 146.38c-2.242 7.514-7.73 15.032-13.88 18.719-6.151 3.686-15.367 4.984-23.05 3.42l-91.452-22.9 47.951-4.487 47.387 11.866c4.343 1.447 7.233 0.598 10.937-1.623 3.705-2.22 5.816-4.369 6.586-8.881l36.654-146.38c1.447-4.342 0.597-7.232-1.623-10.937-2.221-3.704-4.37-5.815-8.882-6.585l-29.704-7.438-1.58-16.89z" fill="currentColor" fill-opacity="0.4"/>
                        <path d="m153.34 0.033116c-1.004-0.045562-1.9996-0.043969-2.9785 0.00391l-122.85 11.494c-7.767 1.077-16.029 5.3638-20.605 10.885-4.576 5.521-7.255 14.434-6.873 22.266l14.059 150.24c1.078 7.766 5.3648 16.029 10.885 20.604 5.521 4.576 14.434 7.255 22.266 6.873l122.85-11.496c7.766-1.078 16.027-5.3628 20.604-10.883 4.575-5.521 7.255-14.435 6.873-22.266l-14.059-150.24c-1.077-7.767-5.3648-16.028-10.885-20.605-4.8309-4.0031-12.259-6.5561-19.287-6.875zm1.5996 15.729c2.8262 0.16252 4.9828 1.3978 7.4766 3.4648 3.326 2.756 5.088 5.2013 5.166 9.7773l14.059 150.24c0.772 4.512-0.50572 7.2414-3.2617 10.566s-5.2004 5.0871-9.7774 5.1641l-122.85 11.494c-4.512 0.773-7.2395-0.50277-10.564-3.2598-3.325-2.756-5.0861-5.2003-5.1641-9.7773l-14.059-150.24c-0.773-4.511 0.50572-7.2385 3.2617-10.564 2.756-3.325 5.1984-5.0861 9.7754-5.1641l122.85-11.494c1.1278-0.19325 2.1439-0.25925 3.0859-0.20508z" fill="currentColor"/>
                        <path d="m122.41 64.494c14.759 0.14499 27.318 11.5 28.709 26.609 0.572 6.208 0.10796 12.037-1.123 17.516-5.841 26.84-29.805 44.776-41.982 50.211-1.715 0.789-4.6378 1.0587-6.4688 0.5957-12.965-3.119-39.803-16.375-50.447-41.697-2.211-5.162-3.7317-10.81-4.3027-17.018-1.485-16.118 10.302-30.355 26.316-31.83 9.441-0.869 18.315 2.943 24.232 9.5 4.62-7.527 12.647-12.895 22.088-13.764 1.0009-0.09219 1.9946-0.13271 2.9785-0.12305z" fill="currentColor"/>
                    </g>
                </svg>
            `;

            btn.appendChild(icon);
            btn.title = 'Export to EroDeck';

            btn.addEventListener('click', async () => {
                btn.disabled = true;
                btn.classList.add('loading');
                const spinner = document.createElement('span');
                spinner.className = 'spinner';
                btn.appendChild(spinner);

                try {
                    await ThreadExporter.export();
                } finally {
                    btn.disabled = false;
                    btn.classList.remove('loading');
                    spinner.remove();
                }
            });

            return btn;
        },

        insert() {
            const likeButton = document.querySelector('.post-action-menu__like').closest('.double-button');
            if (!likeButton) return;

            const btn = this.create();
            likeButton.insertAdjacentElement('afterend', btn);
        }
    };

    // Initialize
    const observer = new MutationObserver((_, obs) => {
        if (document.querySelector('.post-action-menu__like')) {
            ExportButton.insert();
            obs.disconnect();
        }
    });
    observer.observe(document.body, { childList: true, subtree: true });
})();