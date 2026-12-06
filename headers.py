from flask import Flask
from selenium import webdriver
from selenium.webdriver.chrome.options import Options
from selenium.webdriver.chrome.service import Service
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait
from selenium.webdriver.support import expected_conditions as EC
from selenium.common.exceptions import TimeoutException, WebDriverException, StaleElementReferenceException
from webdriver_manager.chrome import ChromeDriverManager
import asyncio
import aiohttp
from datetime import datetime, timezone
import logging
from urllib.parse import urlparse
import time
import random
import json

# Configure module logger
logger = logging.getLogger(__name__)
logger.addHandler(logging.NullHandler())  # Allow parent logger to handle output

def log_prefix(func_name):
    """Create a consistent log prefix"""
    return f"[HEADERS] {func_name}:"

def format_datetime(dt):
    """Format datetime to DD-MM-YYYY HH:mm:ss Z"""
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.strftime('%d-%m-%Y %H:%M:%S %Z')

async def get_media_dates_fallback(url):
    """Fallback method that uses pure aiohttp without WebDriver"""
    logging.info(f"Using aiohttp fallback for URL: {url}")
    
    try:
        async with aiohttp.ClientSession() as session:
            async with session.get(url) as response:
                logging.info(f"Attempting to connect to {url}")
                logging.info(f"Connection status: {response.status}")
                # Handle 4xx and 5xx errors differently
                if 400 <= response.status < 500:
                    # Client errors (4xx) - no retry needed
                    error_msg = {
                        400: 'Bad Request - The server cannot process the request',
                        401: 'Unauthorized - Authentication is required',
                        403: 'Forbidden - Access to this resource is forbidden',
                        404: 'Not Found - The requested resource does not exist',
                    }.get(response.status, f'Client Error {response.status}')
                    return [{
                        'type': 'Error',
                        'error': error_msg,
                        'status_code': response.status,
                        'no_retry': True
                    }]
                elif response.status >= 500:
                    # Server errors (5xx) - can be retried
                    return [{
                        'type': 'Error',
                        'error': f'Server Error {response.status}',
                        'status_code': response.status,
                        'no_retry': False
                    }]
                
                # Parse response headers for Link tags
                content_type = response.headers.get('Content-Type', '').lower()
                if 'text/html' in content_type:
                    html = await response.text()
                    from bs4 import BeautifulSoup
                    soup = BeautifulSoup(html, 'html.parser')
                    
                    # Find all image and icon links
                    media_urls = set()
                    
                    # Add favicon links
                    for link in soup.find_all('link', rel=lambda x: x and ('icon' in x.lower() or 'shortcut' in x.lower())):
                        if 'href' in link.attrs:
                            media_urls.add(link['href'])
                    
                    # Add image sources
                    for img in soup.find_all('img'):
                        if 'src' in img.attrs:
                            media_urls.add(img['src'])
                    
                    # Process each media URL
                    results = []
                    for media_url in media_urls:
                        if media_url.startswith('data:'):
                            continue
                            
                        # Make URL absolute if needed
                        if not media_url.startswith(('http://', 'https://')):
                            from urllib.parse import urljoin
                            media_url = urljoin(url, media_url)
                        
                        last_modified = await get_last_modified(session, media_url)
                        if last_modified and isinstance(last_modified, datetime):
                            results.append({
                                'type': get_media_type(media_url),
                                'url': media_url,
                                'last_modified': format_datetime(last_modified)
                            })
                        elif isinstance(last_modified, dict) and 'error' in last_modified:
                            # Handle error responses
                            results.append({
                                'type': 'Error',
                                'url': media_url,
                                'error': last_modified['error']
                            })
                    
                    return results if results else [{
                        'type': 'Info',
                        'message': 'No media files with last-modified dates found'
                    }]
                else:
                    return [{
                        'type': 'Error',
                        'error': 'Invalid content type',
                        'message': 'The URL does not point to a valid web page'
                    }]
    except Exception as e:
        logging.error(f"Error in fallback method: {str(e)}")
        return [{
            'type': 'Error',
            'error': str(e),
            'message': 'Failed to fetch the page'
        }]

async def get_last_modified(session, url, max_retries=3):
    """Get last-modified header with exponential backoff retry"""
    for attempt in range(max_retries):
        try:
            async with session.head(url, allow_redirects=True) as response:
                # Check response status
                if 400 <= response.status < 500:
                    # Client errors (4xx) - no retry needed
                    error_msg = {
                        400: 'Bad Request',
                        401: 'Unauthorized',
                        403: 'Forbidden',
                        404: 'Not Found',
                    }.get(response.status, f'Client Error {response.status}')
                    logging.error(f"{error_msg} for {url}")
                    return {'error': error_msg, 'status_code': response.status, 'no_retry': True}
                elif response.status >= 500:
                    # Server errors (5xx) - can be retried
                    if attempt < max_retries - 1:
                        backoff = 2 ** attempt
                        logging.warning(f"Server error {response.status} for {url}, retrying in {backoff}s (attempt {attempt + 1}/{max_retries})")
                        await asyncio.sleep(backoff)
                        continue
                    else:
                        logging.error(f"Server error {response.status} for {url} after {max_retries} attempts")
                        return {'error': f'Server Error {response.status}', 'status_code': response.status, 'no_retry': False}
                
                # Validate content type if present
                content_type = response.headers.get('Content-Type', '')
                if content_type and 'text/html' in content_type.lower():
                    logging.warning(f"Unexpected HTML response for {url}")
                    return None
                    
                # Check various possible header names, don't always seem to be standard. 
                last_modified = (
                    response.headers.get('last-modified') or
                    response.headers.get('Last-Modified') or
                    response.headers.get('x-last-modified') or
                    response.headers.get('X-Last-Modified')
                )
                
                if last_modified:
                    try:
                        dt = datetime.strptime(last_modified, '%a, %d %b %Y %H:%M:%S GMT')
                        dt = dt.replace(tzinfo=timezone.utc)
                        return dt
                    except ValueError:
                        logging.warning(f"Invalid date format in header for {url}: {last_modified}")
                        return None
                else:
                    # If HEAD request doesn't work, try GET
                    async with session.get(url, allow_redirects=True) as get_response:
                        last_modified = (
                            get_response.headers.get('last-modified') or
                            get_response.headers.get('Last-Modified') or
                            get_response.headers.get('x-last-modified') or
                            get_response.headers.get('X-Last-Modified')
                        )
                        if last_modified:
                            try:
                                dt = datetime.strptime(last_modified, '%a, %d %b %Y %H:%M:%S GMT')
                                dt = dt.replace(tzinfo=timezone.utc)
                                return dt
                            except ValueError:
                                logging.warning(f"Invalid date format in header for {url}: {last_modified}")
                                return None
                        
                        logging.info(f"No last-modified header found for {url}. Headers: {dict(get_response.headers)}")
                        return None
        
        except aiohttp.ClientError as e:
            if attempt < max_retries - 1:
                backoff = 2 ** attempt
                logging.warning(f"Connection error for {url}, retrying in {backoff}s (attempt {attempt + 1}/{max_retries}): {str(e)}")
                await asyncio.sleep(backoff)
                continue
            else:
                logging.error(f"Error fetching last-modified for {url} after {max_retries} attempts: {str(e)}")
                return None
    
    # Should not reach here, but return None as fallback
    return None

def get_element_with_retry(driver, by, value, max_retries=3, timeout=10):
    """Helper function to get elements with retry logic for stale elements"""
    for attempt in range(max_retries):
        try:
            element = WebDriverWait(driver, timeout).until(
                EC.presence_of_element_located((by, value))
            )
            return element
        except StaleElementReferenceException:
            if attempt == max_retries - 1:
                raise
            time.sleep(1)
    return None

def get_elements_with_retry(driver, by, value, max_retries=3, timeout=10):
    """Helper function to get elements with retry logic for stale elements"""
    for attempt in range(max_retries):
        try:
            elements = WebDriverWait(driver, timeout).until(
                EC.presence_of_all_elements_located((by, value))
            )
            return elements
        except StaleElementReferenceException:
            if attempt == max_retries - 1:
                raise
            time.sleep(1)
    return []

def is_media_url(url):
    """Check if URL is a media file (image, favicon, etc.)"""
    if not url:
        return False
    
    # Skip data URLs
    if url.startswith('data:'):
        return False
    
    # Check for media file extensions
    media_extensions = ('.gif', '.jpg', '.jpeg', '.png', '.svg', '.ico', '.webp', 
                       '.tif', '.tiff', '.bmp', '.heif', '.eps')
    
    url_lower = url.lower()
    return any(url_lower.endswith(ext) for ext in media_extensions)

def get_media_type(url):
    """Determine media type from URL"""
    if not url:
        return 'unknown'
    
    url_lower = url.lower()
    if any(ext in url_lower for ext in ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.heif', '.svg']):
        return 'image'
    elif any(ext in url_lower for ext in ['.ico']):
        return 'favicon'
    else:
        return 'media'

def get_media_dates_with_cdp(driver, url):
    """Get media dates using Chrome DevTools Protocol (CDP) - much faster approach"""
    prefix = log_prefix("get_media_dates_with_cdp")
    logger.info(f"{prefix} Starting CDP-based retrieval for URL: {url}")
    
    try:
        # Hypothesis A,B,C,D: Log driver state and system resources at entry
        import os
        page_load_strategy = driver.capabilities.get('pageLoadStrategy', 'unknown')
        mem_available_mb = 0
        try:
            if hasattr(os, 'sysconf'):
                mem_available_mb = os.sysconf('SC_PAGE_SIZE') * os.sysconf('SC_AVPHYS_PAGES') / 1024 / 1024
        except:
            pass
        logger.info(f"{prefix} [DEBUG-H:A,B,C,D] CDP entry - driver_session={driver.session_id}, page_load_strategy={page_load_strategy}, memory_available_mb={mem_available_mb:.2f}")
        
        # Clear any existing logs
        driver.get_log('performance')
        
        # Hypothesis B,C: Log state before navigation
        current_url_before = driver.current_url
        logger.info(f"{prefix} [DEBUG-H:B,C] Before driver.get() - url={url}, timeout_set=10s, current_url={current_url_before}, session_valid=True")
        
        # Navigate to the page with shorter timeout
        logger.info(f"{prefix} Navigating to: {url}")
        driver.set_page_load_timeout(10)  # Reduced from 15
        
        # Track navigation timing
        import time
        nav_start = time.time()
        
        driver.get(url)
        
        # Hypothesis B,C: Log successful navigation with timing
        nav_duration = time.time() - nav_start
        page_title = driver.title[:100] if driver.title else ""
        logger.info(f"{prefix} [DEBUG-H:B,C] After driver.get() SUCCESS - nav_duration_sec={nav_duration:.3f}, current_url={driver.current_url}, page_title={page_title}")
        
        # Wait for page to load (interactive or complete)
        try:
            WebDriverWait(driver, 3).until(
                lambda d: d.execute_script('return document.readyState') in ['interactive', 'complete']
            )
            logger.info(f"{prefix} Page load complete (interactive or complete)")
        except TimeoutException:
            logger.warning(f"{prefix} Page load timeout - continuing with partial content")
        
        # Reduced wait time
        time.sleep(1)  # Reduced from 2
        
        # Get performance logs with error handling
        try:
            logs = driver.get_log('performance')
            logger.info(f"{prefix} Retrieved {len(logs)} performance log entries")
        except Exception as e:
            logger.error(f"{prefix} Failed to get performance logs: {e}")
            return []
        
        # Process logs with memory management
        media_responses = []
        processed_urls = set()  # Avoid duplicates
        
        # Build a dictionary of media items and their intended types (for redirect tracking)
        media_dict = {}
        
        # Get favicon URLs from the page
        try:
            favicon_selectors = [
                "link[rel='icon']",
                "link[rel='shortcut icon']",
                "link[rel='apple-touch-icon']",
                "link[rel*='icon']"
            ]
            
            favicon_found = False
            for selector in favicon_selectors:
                try:
                    favicon_elements = driver.find_elements(By.CSS_SELECTOR, selector)
                    for favicon in favicon_elements:
                        try:
                            favicon_url = favicon.get_attribute('href')
                            if favicon_url and not favicon_url.startswith('data:'):
                                media_dict[favicon_url] = 'favicon'
                                logger.info(f"{prefix} Found favicon in HTML: {favicon_url}")
                                favicon_found = True
                        except Exception as e:
                            logger.debug(f"{prefix} Error getting favicon href: {str(e)}")
                except Exception as e:
                    logger.debug(f"{prefix} Error with selector {selector}: {str(e)}")
            
            # Add default favicon path if none found
            if not favicon_found:
                from urllib.parse import urlparse
                default_favicon = f"{urlparse(url).scheme}://{urlparse(url).netloc}/favicon.ico"
                media_dict[default_favicon] = 'favicon'
                logger.info(f"{prefix} Added default favicon location: {default_favicon}")
        except Exception as e:
            logger.warning(f"{prefix} Error building favicon dictionary: {str(e)}")
        
        # Actively request favicon URLs to ensure they appear in CDP logs
        favicon_logs = []
        if media_dict:
            logger.info(f"{prefix} Actively requesting {len(media_dict)} media URLs to ensure they're captured")
            for media_url, media_type in media_dict.items():
                if media_type == 'favicon':
                    try:
                        # Use JavaScript to request the favicon, triggering a network request
                        script = f"""
                        (function() {{
                            var img = new Image();
                            img.src = "{media_url}";
                        }})();
                        """
                        driver.execute_script(script)
                        logger.info(f"{prefix} Triggered request for favicon: {media_url}")
                    except Exception as e:
                        logger.warning(f"{prefix} Failed to trigger request for {media_url}: {str(e)}")
            
            # The performance log was already read above, so collect the log entries
            # for these favicon requests as they arrive (otherwise they are never seen)
            favicon_urls = {u for u, t in media_dict.items() if t == 'favicon'}
            pending = set(favicon_urls)
            favicon_request_ids = {}
            deadline = time.time() + 3
            while pending and time.time() < deadline:
                time.sleep(0.25)
                try:
                    new_logs = driver.get_log('performance')
                except Exception as e:
                    logger.warning(f"{prefix} Failed to get favicon performance logs: {e}")
                    break
                favicon_logs.extend(new_logs)
                for log in new_logs:
                    try:
                        msg = json.loads(log['message'])['message']
                        params = msg.get('params', {})
                        if msg.get('method') == 'Network.requestWillBeSent':
                            req_url = params['request']['url']
                            if req_url in favicon_urls:
                                favicon_request_ids.setdefault(params['requestId'], req_url)
                        elif msg.get('method') in ('Network.responseReceived', 'Network.loadingFailed'):
                            done_url = favicon_request_ids.get(params.get('requestId'))
                            if done_url and msg.get('method') == 'Network.loadingFailed':
                                pending.discard(done_url)
                            elif done_url and params.get('response', {}).get('status') not in (301, 302, 303, 307, 308):
                                pending.discard(done_url)
                    except (json.JSONDecodeError, KeyError):
                        continue
            if pending:
                logger.info(f"{prefix} No favicon response captured within timeout for: {sorted(pending)}")

        # Limit the number of page logs processed to prevent memory issues;
        # always include the favicon request logs collected above
        max_logs = 2000
        logs_to_process = (logs[:max_logs] if len(logs) > max_logs else logs) + favicon_logs
        logger.info(f"{prefix} Will process {len(logs_to_process)} of {len(logs) + len(favicon_logs)} log entries")
        
        # Track request ID to original URL mapping for redirect handling
        request_id_to_original_url = {}
        
        # First pass: map request IDs to original URLs
        for log in logs_to_process:
            try:
                message = json.loads(log['message'])
                method = message['message'].get('method')
                
                if method == 'Network.requestWillBeSent':
                    params = message['message']['params']
                    request_id = params['requestId']
                    request_url = params['request']['url']
                    # Store the original request URL (first request for this ID)
                    if request_id not in request_id_to_original_url:
                        request_id_to_original_url[request_id] = request_url
            except (json.JSONDecodeError, KeyError):
                continue
        
        logger.info(f"{prefix} Tracked {len(request_id_to_original_url)} request IDs for redirect handling")
        
        # Second pass: process responses
        for log in logs_to_process:
            try:
                message = json.loads(log['message'])
                method = message['message'].get('method')
                
                if method == 'Network.responseReceived':
                    params = message['message']['params']
                    response = params['response']
                    response_url = response['url']
                    request_id = params['requestId']
                    
                    # Check if this is a media URL
                    if is_media_url(response_url) and response_url not in processed_urls:
                        processed_urls.add(response_url)
                        
                        # Get headers
                        headers = response.get('headers', {})
                        last_modified = (
                            headers.get('last-modified') or
                            headers.get('Last-Modified') or
                            headers.get('x-last-modified') or
                            headers.get('X-Last-Modified')
                        )
                        
                        if last_modified:
                            try:
                                # Parse the date
                                dt = datetime.strptime(last_modified, '%a, %d %b %Y %H:%M:%S GMT')
                                dt = dt.replace(tzinfo=timezone.utc)
                                
                                # Determine media type: check if original request was for a favicon
                                original_url = request_id_to_original_url.get(request_id, response_url)
                                
                                # Preserve 'favicon' type if the original or final URL was declared as one
                                if media_dict.get(original_url) == 'favicon' or media_dict.get(response_url) == 'favicon':
                                    media_type = 'favicon'
                                    if original_url != response_url:
                                        logger.info(f"{prefix} Preserving 'favicon' type through redirect: {original_url} -> {response_url}")
                                else:
                                    # Otherwise determine by file extension of final URL
                                    media_type = get_media_type(response_url)
                                
                                media_responses.append({
                                    'type': media_type,
                                    'url': response_url,
                                    'last_modified': format_datetime(dt),
                                    '_last_modified_dt': dt
                                })
                                
                                logger.info(f"{prefix} Found {media_type}: {response_url} - {format_datetime(dt)}")
                                
                            except ValueError as e:
                                logger.warning(f"{prefix} Invalid date format for {response_url}: {last_modified} - {e}")
                        else:
                            # Log images that were detected but don't have last-modified header
                            # Check if original request was for a favicon
                            original_url = request_id_to_original_url.get(request_id, response_url)
                            if original_url in media_dict and media_dict[original_url] == 'favicon':
                                media_type = 'favicon'
                            else:
                                media_type = get_media_type(response_url)
                            logger.info(f"{prefix} Found {media_type} WITHOUT last-modified header: {response_url}")
                            
            except (json.JSONDecodeError, KeyError) as e:
                logger.debug(f"{prefix} Error parsing log entry: {e}")
                continue
        
        logger.info(f"{prefix} CDP method found {len(media_responses)} media items with last-modified headers")
        return media_responses
        
    except TimeoutException as e:
        # Specific handling for timeout errors
        error_msg = str(e)
        logger.error(f"{prefix} Page load timeout: {error_msg}")
        return [{
            'type': 'Info',
            'error': 'Page Load Timeout',
            'message': 'The page took too long to load or was too resource-intensive. This can happen with very large or complex pages. The page may still be accessible, but we were unable to retrieve header information within the timeout period. Try again later or use a different analysis method.'
        }]
    except Exception as e:
        # Hypothesis A,B,C,D,E: Log detailed exception info with timing
        import traceback
        import time
        nav_duration = time.time() - nav_start if 'nav_start' in locals() else -1
        error_type = type(e).__name__
        error_msg = str(e)[:500]
        driver_alive = hasattr(driver, 'session_id') if 'driver' in locals() else False
        traceback_str = traceback.format_exc()[:1000]
        
        logger.error(f"{prefix} [DEBUG-H:A,B,C,D,E] CDP EXCEPTION - error_type={error_type}, error_msg={error_msg}, nav_duration_sec={nav_duration:.3f}, driver_alive={driver_alive}")
        logger.error(f"{prefix} [DEBUG-H:A,B,C,D,E] CDP EXCEPTION traceback: {traceback_str}")
        logger.error(f"{prefix} Error in CDP method: {str(e)}")
        return []

async def get_media_dates(url):
    prefix = log_prefix("get_media_dates")
    logger.info(f"{prefix} Starting for URL: {url}")
    
    from headers_driver_pool import headers_driver_pool
    
    results = []
    driver = None
    max_retries = 2  # Fewer retries for headers
    session_id = None  # Track session ID for debugging
    
    # Try CDP method first (fastest)
    try:
        logging.info(f"{prefix} Attempting CDP method first")
        driver = headers_driver_pool.get_driver()
        if driver:
            session_id = driver.session_id
            logging.info(f"{prefix} Got WebDriver with session ID: {session_id}")
            
            # Hypothesis D: Log driver state before CDP call
            driver_name = driver.name
            driver_current_url = driver.current_url
            logging.info(f"{prefix} [DEBUG-H:D] Before CDP call - session_id={session_id}, driver_name={driver_name}, driver_current_url={driver_current_url}")
            
            # Try CDP method
            cdp_results = get_media_dates_with_cdp(driver, url)
            # CDP succeeded - return results (even if empty)
            logging.info(f"{prefix} CDP method completed, found {len(cdp_results)} results")
            
            # Hypothesis D: Log results info
            results_empty = len(cdp_results) == 0
            returning_info_msg = not cdp_results
            logging.info(f"{prefix} [DEBUG-H:D] After CDP call - cdp_results_count={len(cdp_results)}, results_empty={results_empty}, returning_info_msg={returning_info_msg}")
            
            headers_driver_pool.return_driver(driver)
            return cdp_results if cdp_results else [{
                'type': 'Info',
                'error': 'No media files with last-modified headers found'
            }]
    except Exception as e:
        # Hypothesis D: Log outer exception
        error_type = type(e).__name__
        error_msg = str(e)[:500]
        logging.warning(f"{prefix} [DEBUG-H:D] CDP outer exception - error_type={error_type}, error_msg={error_msg}")
        logging.warning(f"{prefix} CDP method failed: {str(e)}")
        if driver:
            headers_driver_pool.return_driver(driver)
            driver = None
        # Only proceed to fallback if CDP actually failed
    
    # If CDP method fails, try aiohttp fallback
    try:
        results = await get_media_dates_fallback(url)
        if results and not (len(results) == 1 and results[0].get('type') in ['Error', 'Info']):
            logging.info(f"{prefix} Successfully got results using aiohttp fallback")
            if driver:
                headers_driver_pool.return_driver(driver)
            return results
    except Exception as e:
        logging.warning(f"{prefix} Fallback method failed, will try WebDriver: {str(e)}")
    
    # If we still don't have a driver, try to get one for WebDriver fallback
    if driver is None:
        try:
            logging.info(f"{prefix} Getting WebDriver from pool for fallback")
            driver = headers_driver_pool.get_driver()
            if driver:
                session_id = driver.session_id
                logging.info(f"{prefix} Got WebDriver with session ID: {session_id}")
        except TimeoutError:
            logging.error(f"{prefix} Could not get WebDriver from pool")
            return results if results else await get_media_dates_fallback(url)
        except Exception as e:
            logging.error(f"{prefix} Error getting WebDriver: {str(e)}")
            return results if results else await get_media_dates_fallback(url)
    
    # Use WebDriver fallback method (original DOM-based approach)
    try:
        logging.info(f"{prefix} Using WebDriver fallback method")
        driver.set_page_load_timeout(15)  # Short timeout for headers
        driver.get(url)
        
        try:
            WebDriverWait(driver, 10).until(
                lambda d: d.execute_script('return document.readyState') == 'complete'
            )
            logging.info("Page load complete")
        except TimeoutException:
            logging.warning("Page load timeout - continuing with partial content")
        
        # Dictionary to store media items with their types
        media_dict = {}  # Use dictionary instead of set to maintain order
        
        # Get favicon URLs
        favicon_selectors = [
            "link[rel='icon']",
            "link[rel='shortcut icon']",
            "link[rel='apple-touch-icon']",
            "link[rel*='icon']"
        ]
        
        logging.info("Searching for favicons...")
        favicon_found = False
        for selector in favicon_selectors:
            try:
                favicon_elements = driver.find_elements(By.CSS_SELECTOR, selector)
                for favicon in favicon_elements:
                    try:
                        favicon_url = favicon.get_attribute('href')
                        if favicon_url and not favicon_url.startswith('data:'):
                            media_dict[favicon_url] = 'favicon'
                            logging.info(f"{prefix} Found favicon: {favicon_url}")
                            favicon_found = True
                        else:
                            logging.debug(f"{prefix} Skipping data URL or empty favicon: {favicon_url}")
                    except StaleElementReferenceException:
                        logging.warning(f"{prefix} Stale element reference when getting favicon href, skipping this favicon")
                        continue
                    except Exception as e:
                        logging.warning(f"{prefix} Error getting favicon href: {str(e)}")
                        continue
            except Exception as e:
                logging.warning(f"{prefix} Error getting favicon with selector {selector}: {str(e)}")
        
        if not favicon_found:
            default_favicon = f"{urlparse(url).scheme}://{urlparse(url).netloc}/favicon.ico"
            media_dict[default_favicon] = 'favicon'
            logging.info(f"Added default favicon location: {default_favicon}")
        
        # Get images
        logging.info("Searching for images...")
        try:
            images = driver.find_elements(By.TAG_NAME, 'img')
            for img in images:
                try:
                    src = img.get_attribute('src')
                    if src:
                        media_dict[src] = 'image'
                        logging.info(f"Found image: {src}")
                except StaleElementReferenceException:
                    logging.warning("Stale element reference when getting image src, skipping this image")
                    continue
                except Exception as e:
                    logging.warning(f"Error getting image src: {str(e)}")
                    continue
        except Exception as e:
            logging.warning(f"Error getting images: {str(e)}")
        
        # Filter valid URLs
        VALID_EXTENSIONS = ('.gif', '.jpg', '.jpeg', '.png', '.svg', '.ico', '.webp', 
                          '.tif', '.tiff', '.bmp', '.heif', '.eps')
        
        # Create filtered dictionary
        filtered_media = {
            url: type_ for url, type_ in media_dict.items()
            if url and any(url.lower().endswith(ext) for ext in VALID_EXTENSIONS)
        }
        
        logging.info(f"Found {len(filtered_media)} valid media items")
        
        # Process media URLs with aiohttp
        if not filtered_media:
            logging.info("No valid media items found to check")
            return [{
                'type': 'Info',
                'error': 'No images or icons found on the page to check for last-modified dates.'
            }]

        async with aiohttp.ClientSession() as session:
            tasks = {}  # Dictionary to map tasks to their URLs
            
            for i, media_url in enumerate(filtered_media):
                # Skip data URLs
                if media_url.startswith('data:'):
                    logging.debug(f"Skipping data URL: {media_url}")
                    continue
                
                # Add staggered delay to avoid rate limiting
                if i > 0:  # Don't delay the first request
                    import random
                    await asyncio.sleep(random.uniform(0.1, 0.3))
                    
                task = asyncio.create_task(get_last_modified(session, media_url))
                tasks[task] = media_url
                logging.info(f"Created task for URL: {media_url}")
            
            if not tasks:
                logging.info("No valid URLs to check after filtering")
                return [{
                    'type': 'Info',
                    'error': 'No images or icons found on the page.'
                }]
            
            # Wait for all tasks with timeout
            done, pending = await asyncio.wait(tasks.keys(), timeout=30)
            
            if pending:
                logging.warning(f"{len(pending)} tasks did not complete within timeout")
            
            logging.info(f"Processing {len(done)} completed tasks")
            for task in done:
                media_url = tasks[task]
                try:
                    last_modified = task.result()
                    if isinstance(last_modified, dict) and 'error' in last_modified:
                        # Handle error response
                        if last_modified.get('no_retry', False):
                            # For 4xx errors, add to results and continue
                            results.append({
                                'type': 'Error',
                                'url': media_url,
                                'error': last_modified['error']
                            })
                            logging.info(f"Added error result for {media_url}: {last_modified['error']}")
                        else:
                            # For 5xx errors, allow retry logic to handle it
                            logging.warning(f"Server error for {media_url}: {last_modified['error']}")
                    elif last_modified and isinstance(last_modified, datetime):
                        result = {
                            'type': filtered_media[media_url],
                            'url': media_url,
                            'last_modified': format_datetime(last_modified),
                            '_last_modified_dt': last_modified
                        }
                        results.append(result)
                        logging.info(f"Added result: {result}")
                except Exception as e:
                    logging.error(f"Error processing {media_url}: {str(e)}")
            
            if not results:
                return [{
                    'type': 'Info',
                    'status': 'No Results',
                    'error': 'Image URLs were found but no Last Modified headers were identified.'
                }]
    
    except WebDriverException as e:
        error_message = str(e).lower()
        if any(err in error_message for err in [
            'err_name_not_resolved',
            'err_connection_refused',
            'err_connection_timed_out',
            'err_ssl_protocol_error'
        ]):
            # For connection errors, try aiohttp approach
            if driver:
                headers_driver_pool.return_driver(driver)
                driver = None
            return await get_media_dates_fallback(url)
        else:
            # For other WebDriver errors, return error
            if driver:
                headers_driver_pool.return_driver(driver)
            return await get_media_dates_fallback(url)
    
    finally:
        if driver:
            try:
                # Verify session is still valid before returning
                try:
                    if driver.session_id == session_id:
                        headers_driver_pool.return_driver(driver)
                        logging.info(f"WebDriver with session ID {session_id} returned to pool")
                    else:
                        logging.warning(f"Session ID mismatch: expected {session_id}, got {driver.session_id}")
                        headers_driver_pool._cleanup_driver(driver)
                except Exception:
                    logging.warning("Could not verify session ID, forcing cleanup")
                    headers_driver_pool._cleanup_driver(driver)
            except Exception as e:
                logging.warning(f"Error handling WebDriver cleanup: {str(e)}")
                try:
                    headers_driver_pool._cleanup_driver(driver)
                except Exception as e2:
                    logging.error(f"Final cleanup attempt failed: {str(e2)}")
    
    logging.info(f"Returning {len(results)} results")
    return results

if __name__ == "__main__":
    # Add code to run this module independently, careful of the venv!
    import sys
    if len(sys.argv) > 1:
        url = sys.argv[1]
        results = asyncio.run(get_media_dates(url))
        for result in sorted(results, key=lambda x: x['_last_modified_dt'], reverse=True):
            del result['_last_modified_dt']
            print(result) 